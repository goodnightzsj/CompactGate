import { expect, it } from "vitest";
import { encodeCompactGateCompactionSummary } from "../src/server/protocol-conversion.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["opaque-only", "readable-only", "opaque-then-readable"].flatMap(shape =>
  ["openai_chat", "anthropic_messages", "openai_responses"].map(protocol => ({ shape, protocol }))))(
  "combines individually recoverable states: $shape through $protocol", async ({ shape, protocol }) => {
    const initial = { type: "message", role: "user", content: "The initial region is eu-west-2." };
    const opaque = { type: "compaction", encrypted_content: "synthetic-opaque-first" };
    const readable = { type: "compaction", encrypted_content: encodeCompactGateCompactionSummary("The new task label is Aurora.") };
    const tail = { type: "message", role: "user", content: "Continue." };
    const seen: Array<Record<string, unknown>> = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body.toString());
      seen.push(body);
      if (body.metadata?.stage === "seed") writeJsonResponse(res, { id: "resp_seed", status: "completed", output: [opaque] });
      else if (protocol === "openai_responses") {
        const state = (body.input as Array<Record<string, unknown>>).some(item => item.type === "compaction");
        writeJsonResponse(res, state ? { error: { code: "invalid_responses_request" } }
          : { id: "resp_follow", status: "completed", output: [] }, state ? 400 : 200);
      }
      else if (protocol === "openai_chat") writeJsonResponse(res, { id: "chat_fixture", choices: [{ message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] });
      else writeJsonResponse(res, { id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" });
    });
    const app = await startApp(upstream.url, upstream.url, {
      primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 }
    });
    const headers = { "x-compactgate-session": "mixed-state", "x-codex-beta-features": "remote_compaction_v2" };
    const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false, input: [initial], metadata: { stage: "seed" } }, headers);
    await seed.text();
    expect(seed.status).toBe(200);
    await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
    await app.config.patch({ primary: { upstream_protocol: protocol } });
    const input = shape === "opaque-only" ? [opaque, tail] : shape === "readable-only" ? [readable, tail] : [opaque, readable, tail];
    const follow = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false, input }, headers);
    const text = await follow.text();
    expect(follow.status, JSON.stringify({ text, seen })).toBe(200);
    expect(follow.headers.get("x-compactgate-context-fidelity")).toBe(shape === "opaque-only" ? "exact" : "summary");
    const sent = JSON.stringify(seen.at(-1));
    if (shape !== "readable-only") expect(sent).toContain(initial.content);
    if (shape !== "opaque-only") expect(sent).toContain("The new task label is Aurora.");
  }
);


it("uses a retained old checkpoint alongside a generated cg1 state whose snapshot exceeds retention capacity", async () => {
  const initial = { type: "message", role: "user", content: "Initial region: eu-west-2." };
  const opaque = { type: "compaction", encrypted_content: "synthetic-opaque-old" };
  const recent = { type: "message", role: "user", content: "x".repeat(4 * 1024 * 1024) };
  const summary = "The new task label is Aurora. Keep the initial region.";
  let calls = 0;
  const upstream = await startUpstream(async (req, res) => {
    await captureRequest(req);
    calls++;
    if (calls === 1) writeJsonResponse(res, { id: "resp_seed", status: "completed", output: [opaque] });
    else if (calls === 2) writeJsonResponse(res, { id: "msg_compact", type: "message", role: "assistant",
      content: [{ type: "compaction", content: summary }], stop_reason: "end_turn" });
    else writeJsonResponse(res, { id: "msg_follow", type: "message", role: "assistant",
      content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" });
  });
  const app = await startApp(upstream.url, upstream.url, { primary_failover: {
    auto_schedule: false, state_recovery_retention_hours: 1
  } });
  const headers = { "x-compactgate-session": "generated-mixed-state", "x-codex-beta-features": "remote_compaction_v2" };
  const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false, input: [initial] }, headers);
  await seed.text();
  expect(seed.status).toBe(200);
  await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
  await app.config.patch({ primary: { upstream_protocol: "anthropic_messages" } });
  const middle = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false,
    input: [opaque, recent, { type: "compaction_trigger" }] }, headers);
  const middleBody = await middle.json() as { output: Array<Record<string, unknown>> };
  expect(middle.status, JSON.stringify(middleBody)).toBe(200);
  const generated = middleBody.output.find(item => item.type === "compaction");
  expect(generated?.encrypted_content).toMatch(/^cg1_/);
  await waitForLogEntry(app.url, row => row.request_id === middle.headers.get("x-compactgate-request-id"));
  const follow = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false,
    input: [opaque, recent, generated, { type: "message", role: "user", content: "Continue." }] }, headers);
  const text = await follow.text();
  expect(follow.status, JSON.stringify({ text, calls })).toBe(200);
  expect(calls).toBe(3);
  expect(follow.headers.get("x-compactgate-context-fidelity")).toBe("summary");
});
