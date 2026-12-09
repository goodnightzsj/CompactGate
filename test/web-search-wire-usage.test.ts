import { expect, it } from "vitest";
import { encodeSearchResponse } from "../src/server/web-search-wire.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { sseDataFrames } from "../src/server/sse-frames.js";

const additive = { input_tokens: 4, output_tokens: 3, total_tokens: 15,
  cache_read_input_tokens: 6, cache_creation_input_tokens: 2 };
const inclusive = { input_tokens: 12, output_tokens: 3, total_tokens: 15,
  input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 } };
const response = { status: "completed", output: [] };
const message = { content: [], stop_reason: "end_turn" };
const clients = ["openai_responses", "anthropic_messages"] as const;

for (const client of clients) it.each([false, true])(`${client} preserves own usage extension keys (stream=%s)`, stream => {
  const keys = ["__proto__", "constructor", "toString"];
  const extensions = Object.fromEntries(keys.map(key => [key, JSON.parse('{"__proto__":3,"count":2}')]));
  const source = { input_tokens: 10, output_tokens: 5, ...extensions };
  const encode = (second: Record<string, unknown>) => {
    const body = encodeSearchResponse(client === "openai_responses" ? response : message,
      client, client, stream, [source, second]).body.toString();
    if (!stream) return JSON.parse(body).usage;
    const events = sseDataFrames(body).map(text => JSON.parse(text));
    return client === "openai_responses" ? events.find(event => event.type === "response.completed").response.usage
      : events.find(event => event.type === "message_delta").usage;
  };
  const complete = encode(source);
  for (const key of keys) {
    expect(Object.hasOwn(complete, key)).toBe(true);
    expect(complete[key]).toEqual(JSON.parse('{"__proto__":6,"count":4}'));
  }
  const partial = encode({ input_tokens: 10, output_tokens: 5 });
  expect(keys.filter(key => Object.hasOwn(partial, key))).toEqual([]);
  expect(partial).toMatchObject({ input_tokens: 20, output_tokens: 10, total_tokens: 30 });
});

for (const client of clients) it.each([
  [additive, inclusive], [inclusive, additive], [additive, additive], [inclusive, inclusive]
])(`${client} normalizes round input and cache accounting %#`, (first, second) => {
  for (const upstream of clients) {
    const encoded = encodeSearchResponse(upstream === "openai_responses" ? response : message, upstream, client, false, [first, second]);
    const { usage } = JSON.parse(encoded.body.toString());
    expect(usage).toMatchObject(client === "openai_responses"
      ? { input_tokens: 24, output_tokens: 6, total_tokens: 30, input_tokens_details: { cached_tokens: 12, cache_write_tokens: 4 } }
      : { input_tokens: 8, output_tokens: 6, cache_read_input_tokens: 12, cache_creation_input_tokens: 4 });
    if (upstream === client) expect(usage.total_tokens).toBe(30);
  }
});

it.each(clients)("keeps partial %s counters unknown across differently shaped rounds", client => {
  const partial = { output_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 2 } };
  const { usage } = JSON.parse(encodeSearchResponse(client === "openai_responses" ? response : message,
    client, client, false, [partial, inclusive]).body.toString());
  expect(usage.input_tokens).toBeUndefined();
  expect(usage.output_tokens).toBe(6);
  expect(usage.total_tokens).toBeUndefined();
  if (client === "openai_responses") {
    expect(usage.input_tokens_details?.cached_tokens).toBeUndefined();
    expect(usage.input_tokens_details?.cache_write_tokens).toBe(4);
  } else {
    expect(usage.cache_read_input_tokens).toBeUndefined();
    expect(usage.cache_creation_input_tokens).toBe(4);
  }
  expect(JSON.parse(encodeSearchResponse(client === "openai_responses" ? response : message,
    client, client, false, [partial, {}]).body.toString()).usage).toEqual({});
});

it("preserves a reported total larger than the visible counters", () => {
  const { usage } = JSON.parse(encodeSearchResponse(response, "openai_responses", "openai_responses", false,
    [{ ...additive, total_tokens: 25 }, inclusive]).body.toString());
  expect(usage.total_tokens).toBe(40);
});

for (const client of clients) it.each([false, true])(`${client} normalizes output cache without double counting (mixed=%s)`, mixed => {
  const first = { input_tokens: 4, output_tokens: 3, cache_read_output_tokens: 2, total_tokens: 9 };
  const second = mixed ? { input_tokens: 4, output_tokens: 5, output_tokens_details: { cached_tokens: 2 }, total_tokens: 9 } : first;
  const { usage } = JSON.parse(encodeSearchResponse(client === "openai_responses" ? response : message,
    client, client, false, [first, second]).body.toString());
  expect(usage).toMatchObject({ input_tokens: 8, output_tokens: 10, total_tokens: 18,
    output_tokens_details: { cached_tokens: 4 } });
  expect(normalizeUsageRecord(usage)).toMatchObject({ totalTokens: 18, additiveCachedOutputTokens: false });
});

it.each(clients)("preserves unrelated %s usage extensions when cache dialect changes", client => {
  const extra = { server_tool_use: { web_search_requests: 1 },
    output_tokens_details: { thinking_tokens: 1, accepted_prediction_tokens: 2 } };
  const { usage } = JSON.parse(encodeSearchResponse(client === "openai_responses" ? response : message,
    client, client, false, [{ ...additive, ...extra }, { ...inclusive, ...extra }]).body.toString());
  expect(usage).toMatchObject({ server_tool_use: { web_search_requests: 2 },
    output_tokens_details: { accepted_prediction_tokens: 4 } });
  expect(normalizeUsageRecord(usage)).toMatchObject({ totalTokens: 30, reasoningTokens: 2 });
});

it.each([
  { cached_input_tokens: 8 }, { cached_tokens: 8 }, { input_tokens_details: { cached_tokens: 8 } },
  { prompt_tokens_details: { cached_tokens: 8 } }, { inputTokensDetails: { cachedTokens: 8 } }
])("keeps fresh input and unknown cache reads with an additive aggregate %j", alias => {
  const source = { input_tokens: 4, output_tokens: 3, cache_creation_input_tokens: 2, total_tokens: 15, ...alias };
  for (const client of clients) {
    const { usage } = JSON.parse(encodeSearchResponse(client === "openai_responses" ? response : message,
      client, client, false, [source, source]).body.toString());
    expect(usage.input_tokens).toBe(client === "openai_responses" ? 24 : 8);
    expect(normalizeUsageRecord(usage)).toMatchObject({ totalTokens: 30, cacheReadInputTokens: null });
    if (client === "openai_responses") expect(normalizeUsageRecord(usage).cachedInputTokens).toBeNull();
  }
});

it.each([
  { cache_creation_5m_tokens: 2, cache_creation_1h_tokens: 3 },
  { cache_creation_5m_input_tokens: 2, cache_creation_1h_input_tokens: 3 },
  { cache_creation: { ephemeral5mInputTokens: 2, ephemeral1hInputTokens: 3 } },
  { cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 } }
])("retains Messages cache TTL buckets while normalizing %j", breakdown => {
  const source = { input_tokens: 10, output_tokens: 5, ...breakdown };
  const { usage } = JSON.parse(encodeSearchResponse(message, "anthropic_messages", "anthropic_messages", false,
    [source, source]).body.toString());
  expect(usage).toMatchObject({ cache_creation_input_tokens: 10,
    cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 6 } });
  expect(normalizeUsageRecord(usage).totalTokens).toBe(40);
});

it("retains unknown cache creation extensions without inventing measured cache writes", () => {
  const source = { input_tokens: 10, output_tokens: 5, cache_creation: { vendor_requests: 2 } };
  const { usage } = JSON.parse(encodeSearchResponse(message, "anthropic_messages", "anthropic_messages", false,
    [source, source]).body.toString());
  expect(usage).toMatchObject({ cache_creation: { vendor_requests: 4 } });
  expect(normalizeUsageRecord(usage)).toMatchObject({ totalTokens: 30, cacheCreationInputTokens: null });
});
