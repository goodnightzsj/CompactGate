import { expect, it } from "vitest";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const cases = [
  { name: "canonical cache read control", usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 20 } }, input: 100, total: 105, details: { cached_tokens: 20 } },
  { name: "additive cache read and write", usage: { prompt_tokens: 100, completion_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 40 }, input: 160, total: 165, details: { cached_tokens: 20, cache_write_tokens: 40 } },
  { name: "inclusive cache write", usage: { prompt_tokens: 100, completion_tokens: 5, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 } }, input: 100, total: 105, details: { cached_tokens: 20, cache_write_tokens: 40 } },
  { name: "decimal strings", usage: { prompt_tokens: "100", completion_tokens: "5", total_tokens: "105", prompt_tokens_details: { cached_tokens: "20" } }, input: 100, total: 105, details: { cached_tokens: 20 } }
];

for (const stream of [false, true]) for (const client of ["native", "responses", "compact"]) it.each(cases)(
  `preserves shared-parser knowledge through Chat ($name, stream=${stream}, client=${client})`, async ({ usage, input, total, details }) => {
    const sourceStream = stream && client !== "compact";
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": sourceStream ? "text/event-stream" : "application/json" });
      const response = { id: "chat_synthetic", model: "synthetic", choices: [{ index: 0,
        ...(sourceStream ? { delta: { content: "Synthetic answer" } } : { message: { role: "assistant", content: "Synthetic answer" } }), finish_reason: "stop" }], usage };
      res.end(sourceStream ? `data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n` : JSON.stringify(response));
    });
    const app = await startApp(upstream.url, upstream.url, { primary: { upstream_protocol: "openai_chat" }, compact: { upstream_mode: "split", upstream_protocol: "openai_chat" } });
    const response = await postJson(app.url, client === "native" ? "/v1/chat/completions" : "/v1/responses", {
      model: "synthetic", stream, ...(client === "native" ? { messages: [{ role: "user", content: "Hello" }] }
        : { input: client === "compact" ? [{ type: "message", role: "user", content: "Hello" }, { type: "compaction_trigger" }] : "Hello" })
    });
    expect(response.status).toBe(200);
    const wire = await response.text();
    if (client === "native") {
      const delivered = stream ? sseDataFrames(wire).filter(frame => frame !== "[DONE]").map(frame => JSON.parse(frame)).at(-1).usage : JSON.parse(wire).usage;
      expect(normalizeUsageRecord(delivered).totalTokens).toBe(total);
    } else {
      const delivered = stream ? sseDataFrames(wire).map(frame => JSON.parse(frame)).at(-1).response : JSON.parse(wire);
      expect.soft(delivered.usage).toEqual({ input_tokens: input, output_tokens: 5, total_tokens: total, input_tokens_details: details });
    }
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect.soft(log.total_tokens).toBe(total);
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(result => result.json());
    expect.soft(stats.summary).toMatchObject({ input_tokens: input, total_tokens: total, cache_read_tokens: details.cached_tokens });
    if ("cache_write_tokens" in details) expect.soft(log.cache_creation_input_tokens).toBe(details.cache_write_tokens);
  }
);
