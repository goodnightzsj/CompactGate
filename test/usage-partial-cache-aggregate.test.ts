import { expect, it } from "vitest";
import { extractResponseUsage } from "../src/server/usage.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { mergeUsage } from "../src/server/usage-merge.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const startUsage = { input_tokens: 4, output_tokens: 1, cache_creation_input_tokens: 2, cached_input_tokens: 8 };
const frame = (type: string, fields: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const wire = frame("message_start", { message: { id: "msg_partial_cache", type: "message", role: "assistant", model: "synthetic", content: [], usage: startUsage } }) +
  frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Synthetic answer" } }) +
  frame("content_block_stop", { index: 0 }) +
  frame("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }) +
  frame("message_stop", {});

it.each([
  [{ output_tokens: 4 }, 8, 2, null],
  [{ output_tokens: 4, cache_creation_input_tokens: 3 }, 8, 3, null],
  [{ output_tokens: 4, cached_input_tokens: 9 }, 9, 2, null],
  [{ output_tokens: 4, cache_read_input_tokens: 5 }, 7, 2, 5]
] as const)("preserves the aggregate until a complete split replaces it: %j", (next, cached, write, read) => {
  expect(mergeUsage(normalizeUsageRecord(startUsage), normalizeUsageRecord(next))).toMatchObject({
    inputTokens: 4, outputTokens: 4, cachedInputTokens: cached, cacheCreationInputTokens: write,
    cacheReadInputTokens: read, totalTokens: 8 + cached
  });
});

it("preserves an aggregate with unknown cache writes and through SSE extraction", () => {
  expect(mergeUsage(normalizeUsageRecord({ input_tokens: 4, output_tokens: 1, cache_read_input_tokens: 2, cached_input_tokens: 8 }),
    normalizeUsageRecord({ output_tokens: 4, cache_read_input_tokens: 3 }))).toMatchObject({
    cachedInputTokens: 8, cacheReadInputTokens: 3, cacheCreationInputTokens: null, totalTokens: 16
  });
  expect(extractResponseUsage(Buffer.from(wire), { "content-type": "text/event-stream" })).toMatchObject({
    inputTokens: 4, outputTokens: 4, cachedInputTokens: 8, cacheCreationInputTokens: 2, totalTokens: 16
  });
});

it.each(["cache_read_input_tokens", "cache_creation_input_tokens"])(
  "does not replace an unknown cache split with padding zeroes (known=%s)", known => {
    const first = normalizeUsageRecord({ input_tokens: 4, output_tokens: 3, cached_input_tokens: 8, [known]: 2 });
    const padding = normalizeUsageRecord({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    expect(mergeUsage(first, padding)).toEqual(first);
  });

it("retains the aggregate through the native Messages stream log and SQLite statistics", async () => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire);
  });
  const app = await startApp(upstream.url, undefined, { claude: { base_url: upstream.url, api_key: "synthetic" } });
  const response = await postJson(app.url, "/anthropic/v1/messages", {
    model: "synthetic", stream: true, max_tokens: 64, messages: [{ role: "user", content: "hello" }]
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(wire);
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log).toMatchObject({ stream_outcome: "success", input_tokens: 4, output_tokens: 4,
    cached_input_tokens: 8, cache_creation_input_tokens: 2, total_tokens: 16 });
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  expect(stats.summary).toMatchObject({ input_tokens: 12, output_tokens: 4, cache_creation_tokens: 2, total_tokens: 16 });
});
