import { expect, it } from "vitest";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { anthropicUsageToResponses, openAiInputTokensToAnthropic } from "../src/server/protocol-conversion.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const variants: Array<{
  name: string;
  cache: Record<string, number>;
  total: number;
  details?: Record<string, number>;
}> = [
  { name: "complete split", cache: { cache_read_input_tokens: 300, cache_creation_input_tokens: 600 },
    total: 1005, details: { cached_tokens: 300, cache_write_tokens: 600 } },
  { name: "unknown write", cache: { cache_read_input_tokens: 300, cached_input_tokens: 900 },
    total: 1005, details: { cached_tokens: 300 } },
  { name: "unknown read", cache: { cache_creation_input_tokens: 600, cached_input_tokens: 900 },
    total: 1005, details: { cache_write_tokens: 600 } },
  // Without an additive component, the aggregate only proves the inclusive input floor.
  { name: "aggregate only", cache: { cached_input_tokens: 900 }, total: 905, details: { cached_tokens: 900 } },
  { name: "read alias complete split", cache: { cache_read_tokens: 300, cache_creation_input_tokens: 600 },
    total: 1005, details: { cached_tokens: 300, cache_write_tokens: 600 } },
  { name: "read alias partial split", cache: { cache_read_tokens: 300, cached_input_tokens: 900 },
    total: 1005, details: { cached_tokens: 300 } },
  { name: "write alias complete split", cache: { cache_read_input_tokens: 300, cache_write_tokens: 600 },
    total: 1005, details: { cached_tokens: 300, cache_write_tokens: 600 } },
  { name: "write alias partial split", cache: { cache_write_tokens: 600, cached_input_tokens: 900 },
    total: 1005, details: { cache_write_tokens: 600 } },
  { name: "zero cache", cache: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cached_input_tokens: 0 },
    total: 105, details: { cached_tokens: 0, cache_write_tokens: 0 } },
  { name: "absent cache", cache: {}, total: 105 }
];

for (const compact of [false, true]) for (const stream of [false, true]) it.each(variants)(
  `preserves totals and known components ($name, compact=${compact}, stream=${stream})`, async ({ cache, total, details }) => {
    const usage = { input_tokens: 100, output_tokens: 5, ...cache };
    const content = compact ? { type: "compaction", content: "Synthetic summary" } : { type: "text", text: "Synthetic answer" };
    const stop_reason = compact ? "compaction" : "end_turn";
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end([
          { type: "message_start", message: { id: "msg_synthetic", model: "synthetic", usage: { ...usage, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: content },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 5 } },
          { type: "message_stop" }
        ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
      } else writeJsonResponse(res, { id: "msg_synthetic", type: "message", model: "synthetic", role: "assistant", content: [content], stop_reason, usage });
    });
    const app = await startApp(upstream.url, upstream.url, { primary: { upstream_protocol: "anthropic_messages" },
      compact: { upstream_mode: "split", upstream_protocol: "anthropic_messages" } });
    const response = await postJson(app.url, compact ? "/v1/responses/compact" : "/v1/responses", { model: "synthetic", input: "Hello", stream });
    const text = await response.text();
    expect(response.status).toBe(200);
    const body = stream ? sseDataFrames(text).map(frame => JSON.parse(frame)).at(-1).response : JSON.parse(text);
    expect(body.usage).toEqual({ input_tokens: total - 5, output_tokens: 5, total_tokens: total,
      ...(details ? { input_tokens_details: details } : {}) });
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.total_tokens).toBe(total);
  });

it("preserves an explicit total above the available components", () => {
  expect(anthropicUsageToResponses({ input_tokens: 100, output_tokens: 5, total_tokens: 1200,
    cache_read_input_tokens: 300, cached_input_tokens: 900 })).toEqual({
    input_tokens: 1000, output_tokens: 5, total_tokens: 1200, input_tokens_details: { cached_tokens: 300 }
  });
});

it("count_tokens stays independent of cache-splitting conversion", () => {
  expect(JSON.parse(openAiInputTokensToAnthropic(Buffer.from('{"input_tokens":1000}'), 200).toString()))
    .toEqual({ input_tokens: 1000 });
});
