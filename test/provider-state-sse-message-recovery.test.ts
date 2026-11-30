import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const message = "OpenAI Responses bad request: The encrypted content gAAA...1pU= could not be verified. Reason: Encrypted content could not be decrypted or parsed. [trace_id=b9fc4569530b7053f948cce2cafb369c]";
const completed = { type: "response.completed", response: { id: "resp_r17", status: "completed", output: [] } };
const input = [{ type: "reasoning", id: "rs_r17", summary: [], encrypted_content: "gAAA_fixture_1pU=" },
  { type: "message", role: "user", content: "Continue with the current task." }];

const cases = [
  { name: "standard top-level null code", error: { type: "error", code: null, message, param: null }, repair: true },
  { name: "standard top-level explicit code", error: { type: "error", code: "invalid_encrypted_content", message, param: null }, repair: true },
  { name: "nested request error control", error: { type: "error", error: { type: "invalid_request_error", code: null, message } }, repair: true },
  { name: "unrelated top-level error control", error: { type: "error", code: null, message: "The model is unavailable.", param: null }, repair: false },
  { name: "quoted failure control", error: { type: "error", code: null, message: `The user wrote: ${message}`, param: null }, repair: false },
  { name: "rate limit control", error: { type: "error", code: "rate_limit_exceeded", message, param: null }, repair: false }
];

it.each(cases.flatMap(scenario => ["primary", "local", "remote_v1"].map(mode => ({ ...scenario, mode }))))
  ("recovers only proven early SSE failures: $mode $name", async ({ error, repair, mode }) => {
  const seen: unknown[][] = [];
  const upstream = await startUpstream(async (req, res) => {
    seen.push(JSON.parse((await captureRequest(req)).body).input);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(seen.length === 1 ? error : completed)}\n\n`);
  });
  const app = await startApp(upstream.url, upstream.url);
  const response = await postJson(app.url, mode === "remote_v1" ? "/v1/responses/compact" : "/v1/responses",
    { model: "fixture", stream: true, store: false, input },
    mode === "local" ? { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) } : {});
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(seen).toEqual(repair ? [input, [input[1]]] : [input]);
  expect(text).toContain(JSON.stringify(repair ? completed : error));
});
