import { expect, it } from "vitest";
import { cachedInputTotalTokens, formatCacheHitRate, totalInputTokens } from "../src/ui/logs/log-token-metrics.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each([false, true].flatMap(stream => ["cache_read_input_tokens", "cache_creation_input_tokens"].map(known => ({ stream, known }))))(
  "preserves known cache aggregates in stats and details (stream=$stream, split=$known)", async ({ stream, known }) => {
    const usage = { input_tokens: 4, output_tokens: 3, cached_input_tokens: 8, [known]: 2 };
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      const message = { id: "msg_partial_cache", type: "message", role: "assistant", model: "synthetic",
        content: [{ type: "text", text: "Synthetic answer" }], stop_reason: "end_turn", usage };
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      res.end(stream ? [
        { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: message.content[0] },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
        { type: "message_stop" }
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") : JSON.stringify(message));
    });
    const app = await startApp(undefined, undefined, { claude: { base_url: upstream.url, api_key: "synthetic" } });
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", stream, max_tokens: 64,
      messages: [{ role: "user", content: "hello" }] });
    expect(response.status).toBe(200);
    await response.text();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log).toMatchObject({ input_tokens: 4, output_tokens: 3, cached_input_tokens: 8, total_tokens: 15,
      [known]: 2, [known === "cache_read_input_tokens" ? "cache_creation_input_tokens" : "cache_read_input_tokens"]: null });
    expect.soft(cachedInputTotalTokens(log)).toBe(8);
    expect.soft(totalInputTokens(log)).toBe(12);
    if (known === "cache_read_input_tokens") expect.soft(formatCacheHitRate(log)).toBe("16.7%");
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
    expect(stats.summary).toMatchObject({ input_tokens: 12, output_tokens: 3, total_tokens: 15 });
  });
