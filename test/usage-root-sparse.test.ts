import { expect, it } from "vitest";
import { extractResponseUsage } from "../src/server/usage.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const wire = (frames: readonly unknown[]) => frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("");

it.each([
  { frames: [{ candidate_tokens: 5 }, { thinking_tokens: 2 }], expected: { outputTokens: 7, reasoningTokens: 2, totalTokens: 7 } },
  { frames: [{ prompt_cache_hit_tokens: 3 }, { prompt_cache_miss_tokens: 4 }], expected: { inputTokens: 7, totalTokens: 7 } },
  { frames: [{ cache_creation_5m_input_tokens: 2 }, { cache_creation_1h_input_tokens: 3 }], expected: { cacheCreationInputTokens: 5, totalTokens: 5 } },
  { frames: [{ input_tokens_details: { cache_write_tokens: 3 } }], expected: { cacheCreationInputTokens: 3, totalTokens: 3 } },
  { frames: [{ cache_write_tokens: 0 }], expected: { cacheCreationInputTokens: 0, totalTokens: 0 } },
  { frames: [{ reasoning_tokens: -2 }, { thinking_tokens: "invalid" }], expected: { reasoningTokens: null, totalTokens: null } }
])("recognizes sparse root usage with the same aliases as wrapped usage: $frames", ({ frames, expected }) => {
  for (const values of [frames, frames.map(usage => ({ usage }))]) {
    expect(extractResponseUsage(Buffer.from(wire(values)), { "content-type": "text/event-stream" })).toMatchObject(expected);
  }
  const usage = Object.assign({}, ...frames);
  for (const value of [usage, { usage }]) {
    expect(extractResponseUsage(Buffer.from(JSON.stringify(value)), { "content-type": "application/json" })).toMatchObject(expected);
  }
});

it("records root sparse reasoning through native Chat HTTP and analytics", async () => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire([{ candidate_tokens: 5 }, { thinking_tokens: 2 }]) + "data: [DONE]\n\n");
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "openai_chat" } });
  const response = await postJson(app.url, "/v1/chat/completions", { model: "synthetic", stream: true,
    messages: [{ role: "user", content: "Synthetic accounting fixture" }] });
  await response.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  expect(log).toMatchObject({ output_tokens: 7, reasoning_tokens: 2, total_tokens: 7 });
  expect(stats.summary).toMatchObject({ output_tokens: 7, total_tokens: 7 });
});
