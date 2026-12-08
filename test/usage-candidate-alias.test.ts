import { expect, it } from "vitest";
import { extractUsageFromJsonText, normalizeUsageRecord } from "../src/server/usage-record.js";
import { encodeSearchResponse, readRetriedSearchUsage } from "../src/server/web-search-wire.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each(["candidatesTokenCount", "candidate_tokens"])("reads %s without inventing unknown reasoning", field => {
  expect(normalizeUsageRecord({ input_tokens: 10, [field]: 5 })).toMatchObject({
    inputTokens: 10, outputTokens: 5, totalTokens: 15, reasoningTokens: null
  });
  for (const count of [0, 5]) expect(extractUsageFromJsonText(JSON.stringify({ [field]: count })))
    .toMatchObject({ inputTokens: null, outputTokens: count, reasoningTokens: null });
  expect(normalizeUsageRecord({ output_tokens: 9, [field]: 5 })).toMatchObject({ outputTokens: 9 });
  expect(normalizeUsageRecord({ [field]: 5, thoughtsTokenCount: 2 })).toMatchObject({ outputTokens: 7, reasoningTokens: 2 });
});

for (const stream of [false, true]) it.each(["candidatesTokenCount", "candidate_tokens"])(
  `records %s through HTTP and analytics (stream=${stream})`, async field => {
    const usage = { input_tokens: 10, [field]: 5 };
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      const response = { id: "resp_synthetic", object: "response", status: "completed", model: "synthetic",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }], usage };
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      res.end(stream ? `data: ${JSON.stringify({ type: "response.completed", response })}\n\n` : JSON.stringify(response));
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello", stream });
    expect(response.status).toBe(200);
    await response.text();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
    expect(log).toMatchObject({ input_tokens: 10, output_tokens: 5, total_tokens: 15, reasoning_tokens: null });
    expect(stats.summary).toMatchObject({ input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  });

it.each(["candidatesTokenCount", "candidate_tokens"])("preserves %s through search retry accounting", field => {
  const usage = readRetriedSearchUsage({ status: 400, responseHeaders: { "content-type": "application/json" },
    responseBody: Buffer.from(JSON.stringify({ usage: { input_tokens: 10, [field]: 5 } })),
    responseBodyTruncated: false, firstTokenMs: null, errorSummary: "Synthetic retry", streamSummary: null, clientDisconnectPhase: "none" });
  const result = JSON.parse(encodeSearchResponse({ status: "completed", output: [] }, "openai_responses",
    "openai_responses", false, [usage, usage]).body.toString());
  expect(normalizeUsageRecord(result.usage)).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
});
