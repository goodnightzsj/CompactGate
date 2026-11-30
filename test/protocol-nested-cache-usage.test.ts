import { describe, expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

describe("nested cache creation parity", () => {
  it.each([{ translated: false, compact: false }, { translated: true, compact: false }, { translated: true, compact: true }]
    .flatMap(route => [false, true].flatMap(stream => [false, true].map(aggregate => ({ ...route, stream, aggregate })))))(
    "translated=$translated compact=$compact stream=$stream aggregate=$aggregate", async ({ translated, compact, stream, aggregate }) => {
      const usage = { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 0,
        ...(aggregate ? { cache_creation_input_tokens: 120 } : {}),
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 20 } };
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
        const message = { id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic", content: [compact ? { type: "compaction", content: "Synthetic answer" } : { type: "text", text: "Synthetic answer" }], stop_reason: "end_turn", usage };
        res.end(stream ? [
          { type: "message_start", message: { ...message, content: [] } },
          { type: "content_block_start", index: 0, content_block: message.content[0] },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
          { type: "message_stop" }
        ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") : JSON.stringify(message));
      });
      const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" }, compact: { upstream_mode: "primary" }, claude: { primary: { base_url: upstream.url } } });
      const response = await postJson(app.url, translated ? compact ? "/v1/responses/compact" : "/v1/responses" : "/anthropic/v1/messages", {
        model: "synthetic", stream, max_tokens: 100,
        ...(translated ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] })
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain(compact ? "cg1_" : "Synthetic answer");
      if (translated && !stream) expect.soft(JSON.parse(body).usage).toMatchObject({ input_tokens: 125, output_tokens: 3, total_tokens: 128, input_tokens_details: { cache_write_tokens: 120 } });
      const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
      expect(log.stream_outcome).toBe("success");
      expect.soft(log.cache_creation_input_tokens).toBe(120);
      expect.soft(log.total_tokens).toBe(128);
    }
  );
});
