import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["primary", "local", "remote_v1"].flatMap(mode => ["string", "object", "null", "absent"].map(shape => ({ mode, shape }))))
  ("preserves remote conversation semantics for $mode/$shape", async ({ mode, shape }) => {
  const seen: unknown[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body);
    seen.push(body);
    writeJsonResponse(res, { id: "msg_fixture", type: "message", role: "assistant", content: [
      body.context_management ? { type: "compaction", content: "The visible current turn asks to continue an earlier discussion." }
        : { type: "text", text: "An answer based only on the visible current turn." }
    ], stop_reason: "end_turn" });
  });
  const app = await startApp(upstream.url, upstream.url, {
    primary: { upstream_protocol: "anthropic_messages" }, compact: { upstream_mode: "primary", model_template: "{model}" },
    primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 }
  });
  const conversation = shape === "string" ? "conv_remote_history" : shape === "object" ? { id: "conv_remote_history" } : null;
  const response = await postJson(app.url, mode === "remote_v1" ? "/v1/responses/compact" : "/v1/responses", {
    model: "fixture", store: false, input: "Continue applying the constraints from our previous discussion.",
    ...(shape !== "absent" ? { conversation } : {})
  }, { "x-compactgate-session": "conversation-fixture",
    ...(mode === "local" ? { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) } : {}) });
  const text = await response.text();
  const remote = shape === "string" || shape === "object";
  expect(response.status, JSON.stringify({ text, seen })).toBe(remote ? 422 : 200);
  expect(seen).toHaveLength(remote ? 0 : 1);
  if (remote) expect(text).toContain("conversation");
  else expect(JSON.parse(text)).not.toHaveProperty("error.message");
});
