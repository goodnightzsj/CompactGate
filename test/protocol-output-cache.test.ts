import { expect, it } from "vitest";
import { openAiUsageToAnthropic } from "../src/server/protocol-conversion.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each([
  { cached: 0, reasoning: 5, output: 5 },
  { cached: 2, reasoning: 7, output: 7 }
])("keeps output cache $cached and reasoning $reasoning without counting either twice", ({ cached, reasoning, output }) => {
  const translated = openAiUsageToAnthropic({
    input_tokens: 4, output_tokens: 3, cache_read_output_tokens: cached,
    output_tokens_details: { reasoning_tokens: reasoning }
  });
  expect(translated).toEqual({ input_tokens: 4, output_tokens: output,
    output_tokens_details: { cached_tokens: cached, thinking_tokens: reasoning }, reasoning_tokens: reasoning });
  expect(normalizeUsageRecord(translated).totalTokens).toBe(4 + output);
});

it.each([
  { name: "additive output cache", usage: { input_tokens: 4, output_tokens: 3, cache_read_output_tokens: 2 }, output: 5, cached: 2 },
  { name: "inclusive output cache", usage: { input_tokens: 4, output_tokens: 5, output_tokens_details: { cached_tokens: 2 } }, output: 5, cached: 2 },
  { name: "no cache control", usage: { input_tokens: 4, output_tokens: 5 }, output: 5, cached: null }
])("preserves available output accounting when converting $name", ({ usage, output, cached }) => {
  const translated = openAiUsageToAnthropic(usage);
  const metrics = normalizeUsageRecord(translated);
  expect.soft(metrics.totalTokens).toBe(9);
  expect.soft(metrics.outputTokens).toBe(output);
  expect.soft(metrics.cachedOutputTokens).toBe(cached);
});

it.each([false, true].flatMap(stream => ["responses", "chat"].map(source => ({ stream, source }))))(
  "retains additive cached output over HTTP ($source stream=$stream)", async ({ stream, source }) => {
    const usage = { ...(source === "chat" ? { prompt_tokens: 4, completion_tokens: 3 } : { input_tokens: 4, output_tokens: 3 }), cache_read_output_tokens: 2 };
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      if (source === "responses") {
        const response = { id: "resp_synthetic", model: "synthetic", status: "completed", output: [], usage };
        res.end(stream ? `data: ${JSON.stringify({ type: "response.completed", response })}\n\n` : JSON.stringify(response));
      } else {
        const choice = { index: 0, ...(stream ? { delta: { content: "OK" } } : { message: { role: "assistant", content: "OK" } }), finish_reason: "stop" };
        const response = { id: "chat_synthetic", model: "synthetic", choices: [choice], usage };
        res.end(stream ? `data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n` : JSON.stringify(response));
      }
    });
    const app = await startApp(upstream.url, undefined, {
      claude: { primary: { base_url: upstream.url, upstream_protocol: source === "responses" ? "openai_responses" : "openai_chat", api_key_env: "" } }
    });
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", stream, max_tokens: 20, messages: [{ role: "user", content: "hello" }] });
    expect(response.status).toBe(200);
    const wire = await response.text();
    const delivered = stream ? sseDataFrames(wire).map(frame => JSON.parse(frame)).find(event => event.type === "message_delta").usage : JSON.parse(wire).usage;
    const client = normalizeUsageRecord(delivered);
    expect.soft(client.totalTokens).toBe(9);
    expect.soft(client.outputTokens).toBe(5);
    expect.soft(client.cachedOutputTokens).toBe(2);
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect.soft(log.total_tokens).toBe(9);
    expect.soft(log.cached_output_tokens).toBe(2);
  }
);
