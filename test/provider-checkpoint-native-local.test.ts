import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["primary", "local"].flatMap(mode => [0, 1].map(retention => ({ mode, retention }))))(
  "retains a native Responses checkpoint after $mode completion only when enabled (hours=$retention)", async ({ mode, retention }) => {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body);
    seen.push(body);
    if (body.previous_response_id) {
      writeJsonResponse(res, { error: { type: "invalid_request_error", code: "previous_response_not_found" } }, 400);
    } else writeJsonResponse(res, { id: "resp_native_local", status: "completed", output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "The deployment region is eu-west-2." }] }
    ] });
  });
  const app = await startApp(upstream.url, upstream.url, { compact: { upstream_mode: "primary", model_template: "{model}" },
    primary_failover: { auto_schedule: false, state_recovery_retention_hours: retention } });
  const session = { "x-compactgate-session": `native-${mode}` };
  const initial = { type: "message", role: "user", content: "Remember deployment region eu-west-2." };
  const first = await postJson(app.url, "/v1/responses", { model: "fixture", store: false, input: [initial] },
    { ...session, ...(mode === "local" ? { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) } : {}) });
  expect(first.status).toBe(200);
  const responseId = (await first.json() as { id: string }).id;
  await waitForLogEntry(app.url, row => row.request_id === first.headers.get("x-compactgate-request-id"));
  const follow = await postJson(app.url, "/v1/responses", { model: "fixture", store: false,
    previous_response_id: responseId, input: "What is the region?" }, session);
  const text = await follow.text();
  expect(follow.status, JSON.stringify({ text, seen })).toBe(retention ? 200 : 400);
  expect(follow.headers.get("x-compactgate-context-fidelity")).toBe(retention ? "exact" : null);
  if (retention) expect(JSON.stringify(seen.at(-1)?.input)).toContain(initial.content);
  else expect(seen).toHaveLength(2);
});
