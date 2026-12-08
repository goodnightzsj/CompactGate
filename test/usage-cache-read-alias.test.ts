import { expect, it } from "vitest";
import { mergeUsage } from "../src/server/usage-merge.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { cacheReadInputTokens, formatCacheHitRate } from "../src/ui/logs/log-token-metrics.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each(["none", "root-only", "inclusive-echo"].flatMap(initial => [false, true].map(repeatRoot => ({ initial, repeatRoot }))))(
  "keeps the last observed cache read across a sparse alias change ($initial, repeatRoot=$repeatRoot)", async ({ initial, repeatRoot }) => {
  const final = { input_tokens: 100, output_tokens: 10, total_tokens: 110,
    ...(repeatRoot ? { cache_read_input_tokens: 30 } : {}),
    input_tokens_details: { cached_tokens: 30, cache_write_tokens: 40 } };
  const frames = [
    ...(initial !== "none" ? [{ type: "response.created", response: { id: "audit20", status: "in_progress", output: [],
      usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 20,
        ...(initial === "inclusive-echo" ? { input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 } } : {}) } } }] : []),
    { type: "response.completed", response: { id: "audit20", status: "completed", model: "synthetic", output: [], usage: final } }
  ];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const app = await startApp(upstream.url);
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello", stream: true });
  expect(response.status).toBe(200);
  await response.text();
  const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(entry).toMatchObject({ input_tokens: 100, cached_input_tokens: 30, cache_creation_input_tokens: 40,
    additive_cached_input_tokens: false, total_tokens: 110 });
  expect.soft(formatCacheHitRate(entry)).toBe("30%");
  expect.soft(cacheReadInputTokens(entry)).toBe(30);
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  expect(stats.summary).toMatchObject({ input_tokens: 100, cache_read_tokens: 30, total_tokens: 110 });
});

it.each([0, 10, 30, undefined])("merges an inclusive sparse read without requiring the old alias: %s", read => {
  const previous = normalizeUsageRecord({ input_tokens: 100, cache_read_input_tokens: 20,
    input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 } });
  const next = normalizeUsageRecord({ output_tokens: 10, input_tokens_details: { cached_tokens: read } });
  const merged = mergeUsage(previous, next);
  expect(merged.cacheReadInputTokens).toBe(read === undefined || read === 0 ? 20 : read);
  expect(merged.cacheReadInputTokens).toBe(merged.cachedInputTokens);
  expect(merged.totalTokens).toBe(110);
});

it("does not infer an unknown additive read from a partial aggregate", () => {
  const previous = normalizeUsageRecord({ input_tokens: 4, cache_creation_input_tokens: 2, cached_input_tokens: 8 });
  const next = normalizeUsageRecord({ output_tokens: 3, cached_input_tokens: 9 });
  expect(mergeUsage(previous, next)).toMatchObject({ cacheReadInputTokens: null, cachedInputTokens: 9,
    cacheCreationInputTokens: 2, additiveCachedInputTokens: true, totalTokens: 16 });
});
