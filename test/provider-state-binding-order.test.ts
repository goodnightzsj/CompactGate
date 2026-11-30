import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([false, true])("keeps the newer successful session binding when an older request finishes (recovery=%s)", async recovery => {
  let arrived!: () => void;
  let release!: () => void;
  const held = new Promise<void>(resolve => { arrived = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const newerReasoning = { type: "reasoning", id: "rs_newer_b", encrypted_content: "opaque-synthetic-newer-b", summary: [] };
  const sent: Array<{ target: string; stage: string; input: unknown[] }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body.toString());
    const target = String(req.headers["x-synthetic-target"]);
    sent.push({ target, stage: body.metadata.stage, input: body.input });
    if (body.metadata.stage === "older") {
      if (recovery && body.input.some((item: { type?: string }) => item.type === "reasoning")) {
        writeJsonResponse(res, { error: { code: "invalid_encrypted_content" } }, 400);
        return;
      }
      arrived();
      await gate;
    }
    if (body.metadata.stage === "follow") {
      writeJsonResponse(res, { error: { message: "Synthetic gateway failed before output." } }, 502);
    } else {
      writeJsonResponse(res, { id: `resp_${body.metadata.stage}`, status: "completed",
        output: body.metadata.stage === "newer" ? [newerReasoning] : [] });
    }
  });
  const app = await startApp(upstream.url, upstream.url, {
    primary_failover: { auto_schedule: false },
    profile_scopes: { codex: { active_profile_id: "a", profiles: ["a", "b"].map(id => ({
      id, name: id, config: { primary: { ...DEFAULT_CONFIG.primary, base_url: upstream.url,
        state_domain_id: `synthetic-domain-${id}`, extra_headers: { "x-synthetic-target": id } },
      compact: { ...DEFAULT_CONFIG.compact } }
    })) } }
  });
  const user = { type: "message", role: "user", content: "Synthetic parallel turn." };
  const reasoning = { type: "reasoning", encrypted_content: "opaque-synthetic-older" };
  const send = (profile: string, stage: string, input: unknown[]) => postJson(app.url, "/v1/responses", {
    model: "synthetic", store: false, input, metadata: { stage }
  }, { "x-compactgate-session": "synthetic-binding-order", "x-compactgate-profile": profile });
  const older = send("a", "older", recovery ? [reasoning, user] : [user]);
  await held;
  try {
    const newer = await send("b", "newer", [user]);
    expect(newer.status).toBe(200);
    expect((await newer.json()).output).toEqual([newerReasoning]);
    await waitForLogEntry(app.url, row => row.request_id === newer.headers.get("x-compactgate-request-id"));
  } finally {
    release();
  }
  const finished = await older;
  expect(finished.status).toBe(200);
  await finished.text();
  await waitForLogEntry(app.url, row => row.request_id === finished.headers.get("x-compactgate-request-id"));
  const follow = await send("b", "follow", [newerReasoning, user]);
  await follow.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === follow.headers.get("x-compactgate-request-id"));
  expect(log.provider_state_portability?.source_profile_id).toBe("b");
  expect(log.provider_state_portability?.attempts.map(attempt => attempt.strategy)).toEqual(["original"]);
  expect(sent.filter(item => item.stage === "follow")).toEqual([
    { target: "b", stage: "follow", input: [newerReasoning, user] }
  ]);
});
