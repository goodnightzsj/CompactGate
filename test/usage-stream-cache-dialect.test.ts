import { expect, it } from "vitest";
import { extractResponseUsage } from "../src/server/usage.js";
import { totalInputTokens } from "../src/ui/logs/log-token-metrics.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const frame = (type: string, usage: Record<string, unknown>) => `data: ${JSON.stringify({
  type, response: { id: "resp_cache_fixture", status: type === "response.completed" ? "completed" : "in_progress",
    model: "synthetic", output: [], usage }
})}\n\n`;
const inclusive = { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 20,
  input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 } };
const cases = [
  { name: "nested write arrives late", wire: frame("response.created", {
    input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 20
  }) + frame("response.completed", { ...inclusive, output_tokens: 10, total_tokens: 110 }) },
  { name: "partial tail repeats only root cache read", wire: frame("response.created", inclusive) +
    frame("response.completed", { output_tokens: 10, cache_read_input_tokens: 20, total_tokens: 110 }) }
];

it("keeps a complete inclusive final frame's total", () => {
  const wire = frame("response.completed", { ...inclusive, output_tokens: 10, total_tokens: 110 });
  expect(extractResponseUsage(Buffer.from(wire), { "content-type": "text/event-stream" })).toMatchObject({
    inputTokens: 100, outputTokens: 10, cachedInputTokens: 20, cacheCreationInputTokens: 40,
    additiveCachedInputTokens: false, totalTokens: 110
  });
});

it.each([{}, { input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 } }])(
  "retains explicit additive writes across a sparse tail: %j", tail => {
    const wire = frame("response.created", { input_tokens: 100, output_tokens: 0,
      cache_read_input_tokens: 20, cache_creation_input_tokens: 40 }) +
      frame("response.completed", { output_tokens: 10, ...tail });
    expect(extractResponseUsage(Buffer.from(wire), { "content-type": "text/event-stream" })).toMatchObject({
      inputTokens: 100, outputTokens: 10, cachedInputTokens: 60, cacheCreationInputTokens: 40,
      additiveCachedInputTokens: true, totalTokens: 170
    });
  });

it.each(cases)("preserves inclusive cache across sparse SSE usage: $name", ({ wire }) => {
  expect(extractResponseUsage(Buffer.from(wire), { "content-type": "text/event-stream" })).toMatchObject({
    inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 40,
    cachedInputTokens: 20, additiveCachedInputTokens: false, totalTokens: 110
  });
});

it.each(cases)("keeps native Responses logging and statistics inclusive: $name", async ({ wire }) => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire);
  });
  const app = await startApp(upstream.url);
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", stream: true, input: "hello" });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(wire);
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log).toMatchObject({ input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20,
    cache_creation_input_tokens: 40, additive_cached_input_tokens: false, total_tokens: 110 });
  expect(totalInputTokens(log)).toBe(100);
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  expect(stats.summary).toMatchObject({ input_tokens: 100, output_tokens: 10, total_tokens: 110 });
});
