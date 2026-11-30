import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it("keeps a complete local-shell exchange when generic recovery activates through the real HTTP gate", async () => {
  const call = { type: "local_shell_call", id: "ls_old", call_id: "call_shell", status: "completed",
    action: { type: "exec", command: ["pwd"], env: {} } };
  const output = { type: "local_shell_call_output", id: "call_shell", output: "/fixture/work" };
  const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body.toString());
    requests.push(body);
    const bad = Array.isArray(body.input) && body.input.some((item: Record<string, unknown>) => item.type === "reasoning");
    writeJsonResponse(res, bad ? { error: { message: "upstream failed" } }
      : { id: "resp_fixture", status: "completed", output: [] }, bad ? 502 : 200);
  });
  const app = await startApp(upstream.url, upstream.url, { primary_failover: { auto_schedule: false } });
  const health = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "warmup" });
  expect(health.status).toBe(200);
  await health.text();
  await waitForLogEntry(app.url, row => row.request_id === health.headers.get("x-compactgate-request-id"));
  requests.length = 0;
  const request = { model: "synthetic", store: false, input: [
    { type: "reasoning", encrypted_content: null, summary: [] }, call, output,
    { type: "message", role: "user", content: "Use the tool output" }
  ] };
  const headers = { "x-compactgate-session": "local-shell-recovery-fixture" };
  const first = await postJson(app.url, "/v1/responses", request, headers);
  expect(first.status).toBe(502);
  await first.text();
  await waitForLogEntry(app.url, row => row.request_id === first.headers.get("x-compactgate-request-id"));
  const second = await postJson(app.url, "/v1/responses", request, headers);
  expect(second.status).toBe(200);
  await second.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === second.headers.get("x-compactgate-request-id"));
  expect(log.provider_state_portability?.attempts.map(attempt => attempt.strategy)).toEqual(["original", "cpa", "cross_domain"]);
  expect(requests).toHaveLength(4);
  expect(requests.at(-1)?.input).toContainEqual(output);
});
