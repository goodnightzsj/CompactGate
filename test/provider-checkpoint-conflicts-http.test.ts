import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([false, true])("does not restore conflicting native SSE output (conflict=%s)", async conflict => {
  const user = { type: "message", role: "user", content: "Choose a region." };
  const answer = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Deploy to eu-west-2." }] };
  const other = { ...answer, content: [{ type: "output_text", text: "Deploy to us-east-1." }] };
  const seen: Array<{ input?: unknown[]; previous_response_id?: string }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body.toString());
    seen.push(body);
    if (seen.length === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end([answer, conflict ? other : answer].map(item => `data: ${JSON.stringify({
        type: "response.completed", response: { id: "resp_seed", status: "completed", output: [item] }
      })}\n\n`).join(""));
    } else if (body.previous_response_id) {
      writeJsonResponse(res, { error: { code: "previous_response_not_found", type: "invalid_request_error" } }, 400);
    } else writeJsonResponse(res, { id: "resp_follow", status: "completed", output: [] });
  });
  const app = await startApp(upstream.url, undefined, { primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 } });
  const headers = { "x-compactgate-session": `conflicting-output-${conflict}` };
  const seed = await postJson(app.url, "/v1/responses", { model: "fixture", store: false, stream: true, input: [user] }, headers);
  expect(seed.status).toBe(200);
  await seed.text();
  await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
  const response = await postJson(app.url, "/v1/responses", { model: "fixture", store: false,
    previous_response_id: "resp_seed", input: [{ type: "message", role: "user", content: "Continue." }] }, headers);
  await response.text();
  await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(response.status, JSON.stringify(seen)).toBe(conflict ? 400 : 200);
  expect(seen).toHaveLength(conflict ? 2 : 3);
  if (!conflict) expect(seen.at(-1)?.input).toContainEqual(answer);
});
