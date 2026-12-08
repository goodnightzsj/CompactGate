import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { resolveLogDatabasePath } from "../src/server/logger.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { extractResponseUsage } from "../src/server/usage.js";
import { mergeUsage } from "../src/server/usage-merge.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { sumRoundUsage } from "../src/server/web-search-fallback.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const cases = [
  { name: "explicit input followed by cache-hit-only details", first: { prompt_tokens: 123, completion_tokens: 0 },
    last: { prompt_cache_hit_tokens: 100, completion_tokens: 45 } },
  { name: "cache-hit followed by cache-miss", first: { prompt_cache_hit_tokens: 100, completion_tokens: 0 },
    last: { prompt_cache_miss_tokens: 23, completion_tokens: 45 } },
  { name: "cache-miss followed by cache-hit", first: { prompt_cache_miss_tokens: 23, completion_tokens: 0 },
    last: { prompt_cache_hit_tokens: 100, completion_tokens: 45 } }
];
const wireFor = (first: object, last: object) => [
  { id: "chat_sparse_input", object: "chat.completion.chunk", model: "synthetic",
    choices: [{ index: 0, delta: { role: "assistant", content: "Synthetic answer" }, finish_reason: null }], usage: first },
  { id: "chat_sparse_input", object: "chat.completion.chunk", model: "synthetic",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: last }
].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";

it.each(cases)("retains input knowledge across $name", ({ first, last }) => {
  expect(extractResponseUsage(Buffer.from(wireFor(first, last)), { "content-type": "text/event-stream" }))
    .toMatchObject({ inputTokens: 123, outputTokens: 45, cachedInputTokens: 100, totalTokens: 168 });
});

it.each(cases.flatMap(item => ["chat", "responses", "anthropic"].map(client => ({ ...item, client })) ))(
  "keeps wire, storage and stats consistent across $name, client=$client", async ({ first, last, client }) => {
    const wire = wireFor(first, last);
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire);
    });
    const app = await startApp(upstream.url, undefined, {
      primary: { upstream_protocol: "openai_chat" },
      claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_chat", api_key_env: "" } }
    });
    const response = await postJson(app.url, client === "responses" ? "/v1/responses" :
      client === "chat" ? "/v1/chat/completions" : "/anthropic/v1/messages", {
      model: "synthetic", stream: true, max_tokens: 128,
      ...(client === "responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] })
    });
    expect(response.status).toBe(200);
    const actual = await response.text();
    if (client === "chat") expect(actual).toBe(wire);
    else {
      const events = sseDataFrames(actual).map(data => JSON.parse(data));
      if (client === "responses") expect(events.at(-1).response.usage).toMatchObject({
        input_tokens: 123, output_tokens: 45, total_tokens: 168, input_tokens_details: { cached_tokens: 100 }
      });
      else expect(events.find(event => event.type === "message_delta").usage).toMatchObject({
        input_tokens: 23, output_tokens: 45, cache_read_input_tokens: 100
      });
    }
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    const input = client === "anthropic" ? 23 : 123;
    expect(entry).toMatchObject({ input_tokens: input, output_tokens: 45, cached_input_tokens: 100,
      additive_cached_input_tokens: client === "anthropic", total_tokens: 168 });
    const db = new DatabaseSync(resolveLogDatabasePath(app.config.getConfigPath()), { readOnly: true });
    try {
      expect(db.prepare("SELECT input_tokens, total_tokens FROM request_logs WHERE request_id = ?").get(entry.request_id))
        .toMatchObject({ input_tokens: input, total_tokens: 168 });
    } finally { db.close(); }
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
    expect(stats.summary).toMatchObject({ input_tokens: 123, output_tokens: 45, cache_read_tokens: 100, total_tokens: 168 });
  }
);

it.each([
  [{ prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 23 }],
  [{ prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 23 }, { prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 23 }],
  [{ prompt_cache_hit_tokens: 90 }, { prompt_cache_hit_tokens: 100 }, { prompt_cache_miss_input_tokens: 23 }],
  [{ cachedContentTokenCount: 100 }, { prompt_cache_miss_tokens: 23 }],
  [{ cached_content_token_count: 100 }, { prompt_cache_miss_tokens: 23 }],
  [{ prompt_tokens: 0 }, { prompt_cache_hit_tokens: 100 }, { prompt_cache_miss_tokens: 23 }],
  [{ prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 23 }, { prompt_tokens: 0, completion_tokens: 45 }],
  [{ prompt_tokens: 123 }, { prompt_cache_miss_tokens: 23 }]
])("merges cumulative components and zero padding across %j", (...parts) => {
  let usage = normalizeUsageRecord({ completion_tokens: 45 });
  for (const part of parts) usage = mergeUsage(usage, normalizeUsageRecord(part));
  expect(usage).toMatchObject({ inputTokens: 123, outputTokens: 45, totalTokens: 168 });
});

it.each([110, 130])("honors a later explicit input total of %s", (prompt_tokens) => {
  const initial = normalizeUsageRecord({ prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 23, completion_tokens: 45 });
  const updated = mergeUsage(initial, normalizeUsageRecord({ prompt_tokens }));
  expect(updated).toMatchObject({ inputTokens: prompt_tokens, totalTokens: prompt_tokens + 45 });
  expect(mergeUsage(updated, normalizeUsageRecord({ prompt_cache_miss_tokens: 24 })).inputTokens).toBe(prompt_tokens);
});

it("preserves an explicit zero over its own breakdown without exposing provenance in JSON", () => {
  const usage = normalizeUsageRecord({ prompt_tokens: 0, prompt_cache_hit_tokens: 100, completion_tokens: 45 });
  const merged = mergeUsage(normalizeUsageRecord({}), usage);
  expect(merged.inputTokens).toBe(0);
  expect(mergeUsage(merged, normalizeUsageRecord({ completion_tokens: 46 })).inputTokens).toBe(0);
  expect(Object.keys(JSON.parse(JSON.stringify(merged)))).toEqual(Object.keys(usage));
});

it("does not reuse single-round provenance after adding separate search rounds", () => {
  const round = normalizeUsageRecord({ prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 23, completion_tokens: 45 });
  const sum = sumRoundUsage(round, round);
  expect(sum).toMatchObject({ inputTokens: 246, outputTokens: 90, cachedInputTokens: 200, totalTokens: 336 });
  expect(mergeUsage(sum, normalizeUsageRecord({ completion_tokens: 90 })))
    .toMatchObject({ inputTokens: 246, cachedInputTokens: 200, totalTokens: 336 });
});
