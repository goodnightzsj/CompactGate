import { expect, it } from "vitest";
import { extractResponseUsage } from "../src/server/usage.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { mergeUsage } from "../src/server/usage-merge.js";
import { sumRoundUsage } from "../src/server/web-search-fallback.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const start = { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0,
  cache_creation_input_tokens: 120 };
const cases = [
  { name: "write aggregate followed by a partial TTL breakdown", first: start,
    last: { output_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 100 } } },
  { name: "two write TTL buckets in separate frames", first: {
    input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 100 }
  }, last: { output_tokens: 3, cache_creation: { ephemeral_1h_input_tokens: 20 } } }
];
const frame = (type: string, fields: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const wireFor = (first: object, last: object, compact = false) => frame("message_start", { message: {
  id: "msg_cache_components", type: "message", role: "assistant", model: "synthetic", content: [], usage: first
} }) + frame("content_block_start", { index: 0, content_block: compact ? { type: "compaction", content: "synthetic summary" } : { type: "text", text: "synthetic answer" } }) +
  frame("content_block_stop", { index: 0 }) +
  frame("message_delta", { delta: { stop_reason: "end_turn" }, usage: last }) + frame("message_stop", {});

it("control: a complete TTL breakdown has total 128", () => {
  expect(extractResponseUsage(Buffer.from(wireFor({ input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 20 } }, { output_tokens: 3 })),
  { "content-type": "text/event-stream" })).toMatchObject({ cacheCreationInputTokens: 120, totalTokens: 128 });
});

it("control: repeated cumulative TTL counters are not summed twice", () => {
  const usage = { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 20 } };
  expect(extractResponseUsage(Buffer.from(wireFor(usage, { ...usage, output_tokens: 3 })),
    { "content-type": "text/event-stream" })).toMatchObject({ cacheCreationInputTokens: 120, totalTokens: 128 });
});

it("control: a later explicit cache-write aggregate still updates the total", () => {
  expect(extractResponseUsage(Buffer.from(wireFor(start, { output_tokens: 3, cache_creation_input_tokens: 140 })),
    { "content-type": "text/event-stream" })).toMatchObject({ cacheCreationInputTokens: 140, totalTokens: 148 });
});

it.each(cases)("retains all write components in $name", ({ first, last }) => {
  expect(extractResponseUsage(Buffer.from(wireFor(first, last)), { "content-type": "text/event-stream" }))
    .toMatchObject({ inputTokens: 5, outputTokens: 3, cacheCreationInputTokens: 120, totalTokens: 128 });
});

it.each(cases)("keeps native log/stat totals for $name", async ({ first, last }) => {
  const wire = wireFor(first, last);
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire);
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", {
    model: "synthetic", stream: true, max_tokens: 50, messages: [{ role: "user", content: "hello" }]
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(wire);
  const row = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  expect.soft(row).toMatchObject({ input_tokens: 5, output_tokens: 3, cache_creation_input_tokens: 120, total_tokens: 128 });
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  expect(stats.summary).toMatchObject({ input_tokens: 125, output_tokens: 3, cache_creation_tokens: 120, total_tokens: 128 });
});

it.each(cases.flatMap(item => [false, true].map(compact => ({ ...item, compact })) ))(
  "keeps translated usage for $name, compact=$compact", async ({ first, last, compact }) => {
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wireFor(first, last, compact));
    });
    const app = await startApp(upstream.url, undefined, {
      primary: { upstream_protocol: "anthropic_messages" }, compact: { upstream_mode: "primary" }
    });
    const response = await postJson(app.url, compact ? "/v1/responses/compact" : "/v1/responses", {
      model: "synthetic", stream: true, input: "hello"
    });
    expect(response.status).toBe(200);
    const events = sseDataFrames(await response.text()).map(data => JSON.parse(data));
    expect(events.at(-1)?.response.usage).toMatchObject({ input_tokens: 125, output_tokens: 3, total_tokens: 128,
      input_tokens_details: { cache_write_tokens: 120 } });
    const row = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(row).toMatchObject({ cache_creation_input_tokens: 120, total_tokens: 128 });
  }
);

it.each([
  [{ cache_creation_5m_tokens: 100 }, { cache_creation: { ephemeral_1h_input_tokens: 20 } }],
  [{ cache_creation: { ephemeral_5m_input_tokens: 100 } }, { cache_creation_1h_input_tokens: 20 }],
  [{ cache_creation_5m_tokens: 90 }, { cache_creation_5m_input_tokens: 100 }, { cache_creation_1h_tokens: 20 }],
  [{ cache_creation_input_tokens: 0 }, { cache_creation_5m_tokens: 100 }, { cache_creation_1h_tokens: 20 }],
  [{ cache_creation_5m_tokens: 100, cache_creation_1h_tokens: 20 }, { cache_creation_input_tokens: 0, output_tokens: 2 }],
  [{ cache_creation_input_tokens: 120 }, { cache_creation_5m_tokens: 100 }, { cache_creation_1h_tokens: 20 }],
  [{ cache_creation_5m_tokens: 100 }, { cache_creation_input_tokens: 120 }, { cache_creation_1h_tokens: 20 }]
])("retains independent buckets and zero-padding semantics across %j", (...parts) => {
  let usage = normalizeUsageRecord({ input_tokens: 5, output_tokens: 3 });
  for (const part of parts) usage = mergeUsage(usage, normalizeUsageRecord(part));
  expect(usage).toMatchObject({ cacheCreationInputTokens: 120, cachedInputTokens: 120, cacheReadInputTokens: null });
  expect(mergeUsage(usage, normalizeUsageRecord({ output_tokens: 3 }))).toMatchObject({ totalTokens: 128 });
});

it("prefers an explicit aggregate, deduplicates bucket aliases and does not leak merge state to JSON", () => {
  const normalized = normalizeUsageRecord({ cache_creation_5m_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 20 } });
  expect(normalized.cacheCreationInputTokens).toBe(120);
  const updated = mergeUsage(normalized, normalizeUsageRecord({ cache_creation_input_tokens: 110 }));
  expect(updated.cacheCreationInputTokens).toBe(110);
  expect(Object.keys(JSON.parse(JSON.stringify(updated)))).toEqual(Object.keys(normalized));
  const sum = sumRoundUsage(normalized, normalized);
  expect(mergeUsage(sum, normalizeUsageRecord({ output_tokens: 3 })).cacheCreationInputTokens).toBe(240);
});

it("keeps an explicit zero authoritative over its own breakdown when merged after an empty frame", () => {
  const usage = normalizeUsageRecord({ output_tokens: 3, cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 100 } });
  expect(usage.cacheCreationInputTokens).toBe(0);
  const merged = mergeUsage(normalizeUsageRecord({}), usage);
  expect(merged).toEqual(usage);
  expect(mergeUsage(merged, normalizeUsageRecord({ output_tokens: 4 })).cacheCreationInputTokens).toBe(0);
});
