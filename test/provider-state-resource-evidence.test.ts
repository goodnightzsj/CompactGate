import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["none", "openai_responses", "openai_chat", "anthropic_messages"] as const)(
  "requires native Responses health before generic recovery after a %s seed", async protocol => {
    const attempts: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      if (req.url === "/v1/chat/completions") {
        writeJsonResponse(res, { id: "chat_seed", choices: [{ message: { role: "assistant", content: "Healthy chat." }, finish_reason: "stop" }] });
        return;
      }
      if (req.url === "/v1/messages") {
        writeJsonResponse(res, { id: "msg_seed", type: "message", content: [{ type: "text", text: "Healthy messages." }], stop_reason: "end_turn" });
        return;
      }
      if (body.metadata?.fixture_seed) {
        writeJsonResponse(res, { id: "resp_seed", status: "completed", output: [] });
        return;
      }
      const reasoning = body.input.find((item: { type?: string }) => item.type === "reasoning");
      attempts.push(reasoning ? Object.hasOwn(reasoning, "encrypted_content") ? "original" : "cpa" : "cross_domain");
      writeJsonResponse(res, { error: { message: "Synthetic gateway failed before generation." } }, 502);
    });
    const app = await startApp(upstream.url, upstream.url, { primary_failover: { auto_schedule: false } });
    if (protocol !== "none") {
      await app.config.patch({ primary: { upstream_protocol: protocol } });
      const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Seed target health.", metadata: { fixture_seed: true } },
        { "x-compactgate-session": "health-protocol-seed" });
      expect(seed.status, await seed.text()).toBe(200);
      await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
      await app.config.patch({ primary: { upstream_protocol: "openai_responses" } });
    }
    for (let index = 0; index < 2; index++) {
      const response = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false, input: [
        { type: "reasoning", id: "rs_fixture", encrypted_content: "opaque-synthetic-r20", summary: [] },
        { type: "message", role: "user", content: "Continue." }
      ] }, { "x-compactgate-session": "health-protocol-unknown" });
      expect(response.status, await response.text()).toBe(502);
      await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    }
    expect(attempts).toEqual(protocol === "openai_responses"
      ? ["original", "original", "cpa", "cross_domain"] : ["original", "original"]);
  }
);


it.each(["same", "base-path", "project", "credential", "api-key", "anthropic-api-key", "x-anthropic-api-key"] as const)(
  "does not reuse generic-recovery health after changing the target %s", async change => {
    const resourceHeaders: Record<string, string> = { "api-key": "synthetic-a", "anthropic-api-key": "synthetic-a", "x-anthropic-api-key": "synthetic-a" };
    const seen: Array<{ url: string; project?: string; authorization?: string; credentialAlias?: string; strategy: string }> = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      if (body.metadata?.fixture_seed) {
        writeJsonResponse(res, { id: "resp_seed", status: "completed", output: [] });
        return;
      }
      const reasoning = body.input.find((item: { type?: string }) => item.type === "reasoning");
      seen.push({ url: req.url ?? "", project: req.headers["openai-project"] as string | undefined,
        authorization: req.headers.authorization, credentialAlias: req.headers[change] as string | undefined,
        strategy: reasoning ? Object.hasOwn(reasoning, "encrypted_content") ? "original" : "cpa" : "cross_domain" });
      writeJsonResponse(res, { error: { message: "Synthetic resource failed before generation." } }, 502);
    });
    const app = await startApp(upstream.url, upstream.url, {
      primary: { base_url: `${upstream.url}/tenant-a`, api_key: "synthetic-key-a", extra_headers: { "openai-project": "synthetic-project-a" } },
      primary_failover: { auto_schedule: false }
    });
    const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Check the first resource.", metadata: { fixture_seed: true } },
      { ...resourceHeaders, "x-compactgate-session": "health-resource-seed" });
    expect(seed.status, await seed.text()).toBe(200);
    await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
    if (change === "base-path") await app.config.patch({ primary: { base_url: `${upstream.url}/tenant-b` } });
    if (change === "project") await app.config.patch({ primary: { extra_headers: { "openai-project": "synthetic-project-b" } } });
    if (change === "credential") await app.config.patch({ primary: { api_key: "synthetic-key-b" } });
    if (Object.hasOwn(resourceHeaders, change)) resourceHeaders[change] = "synthetic-b";
    for (let index = 0; index < 2; index++) {
      const response = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false, input: [
        { type: "reasoning", id: "rs_fixture", encrypted_content: "opaque-synthetic-r20", summary: [] },
        { type: "message", role: "user", content: "Continue." }
      ] }, { ...resourceHeaders, "x-compactgate-session": "health-resource-unknown" });
      expect(response.status, await response.text()).toBe(502);
      await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    }
    if (change === "base-path") expect(seen.every(item => item.url === `${new URL(upstream.url).pathname}/tenant-b/responses`), JSON.stringify(seen)).toBe(true);
    if (change === "project") expect(seen.every(item => item.project === "synthetic-project-b")).toBe(true);
    if (change === "credential") expect(seen.every(item => item.authorization === "Bearer synthetic-key-b")).toBe(true);
    if (Object.hasOwn(resourceHeaders, change)) expect(seen.every(item => item.credentialAlias === "synthetic-b")).toBe(true);
    expect(seen.map(item => item.strategy), JSON.stringify(seen)).toEqual(change === "same"
      ? ["original", "original", "cpa", "cross_domain"] : ["original", "original"]);
  }
);


it.each(["same", "base-path", "project"] as const)(
  "counts unknown-state failures within the actual target resource: %s", async change => {
    const attempts: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      if (body.metadata?.fixture_seed) {
        writeJsonResponse(res, { id: `resp_seed_${body.metadata.fixture_seed}`, status: "completed", output: [] });
        return;
      }
      const reasoning = body.input.find((item: { type?: string }) => item.type === "reasoning");
      attempts.push(reasoning ? Object.hasOwn(reasoning, "encrypted_content") ? "original" : "cpa" : "cross_domain");
      writeJsonResponse(res, { error: { message: "Synthetic gateway failed before generation." } }, 502);
    });
    const app = await startApp(upstream.url, upstream.url, {
      primary: { base_url: `${upstream.url}/tenant-a`, extra_headers: { "openai-project": "synthetic-a" } },
      primary_failover: { auto_schedule: false }
    });
    for (let index = 0; index < 2; index++) {
      if (index === 1 && change === "base-path") await app.config.patch({ primary: { base_url: `${upstream.url}/tenant-b` } });
      if (index === 1 && change === "project") await app.config.patch({ primary: { extra_headers: { "openai-project": "synthetic-b" } } });
      const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Check the current resource.", metadata: { fixture_seed: index + 1 } },
        { "x-compactgate-session": `failure-resource-health-${index}` });
      expect(seed.status, await seed.text()).toBe(200);
      await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
      const response = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false, input: [
        { type: "reasoning", id: "rs_fixture", encrypted_content: "opaque-synthetic-r20", summary: [] },
        { type: "message", role: "user", content: "Continue." }
      ] }, { "x-compactgate-session": "failure-resource-unknown" });
      expect(response.status, await response.text()).toBe(502);
      await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    }
    expect(attempts).toEqual(change === "same"
      ? ["original", "original", "cpa", "cross_domain"] : ["original", "original"]);
  }
);
