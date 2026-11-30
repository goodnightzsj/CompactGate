import { describe, expect, it } from "vitest";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

describe("partial Responses usage through Messages", () => {
  it("does not report missing parents or double count their known components", () => {
    const parts = { input_tokens_details: { cached_tokens: 12 }, output_tokens_details: { reasoning_tokens: 4 } };
    expect(normalizeUsageRecord(parts)).toMatchObject({ inputTokens: null, outputTokens: null, totalTokens: 16 });
    expect(normalizeUsageRecord({ ...parts, output_tokens: 8 }).totalTokens).toBe(20);
    expect(normalizeUsageRecord({ ...parts, output_tokens: 8, input_tokens: 20 }).totalTokens).toBe(28);
  });

  it.each(["missing", "zero", "known"])("retains final failed usage after a %s starting count", async prefix => {
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end([
        { type: "response.created", response: { model: "synthetic", usage: prefix === "missing" ? null
          : { input_tokens: prefix === "known" ? 5 : 0, output_tokens: 0, input_tokens_details: { cached_tokens: prefix === "known" ? 2 : 0 } } } },
        { type: "response.failed", response: { id: "resp_synthetic", model: "synthetic", status: "failed", output: [],
          error: { type: "server_error", message: "Synthetic partial failure" },
          usage: { input_tokens: 7, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } } } }
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    });
    const app = await startApp(upstream.url, undefined, { claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: "" } } });
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hello" }] });
    const wire = await response.text();
    expect(wire).toContain("Synthetic partial failure");
    expect(wire).not.toContain('"type":"message_stop"');
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.stream_outcome).not.toBe("success");
    expect(log).toMatchObject({ input_tokens: 7, output_tokens: 3, cached_input_tokens: 2, total_tokens: 10 });
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
    expect(stats.summary).toMatchObject({ usage_observed_requests: 1, input_tokens: 7, output_tokens: 3, total_tokens: 10 });
  });

  it("merges cache-only tails with earlier input, output, and reasoning counts", async () => {
    const stream = createResponsesToAnthropicStream();
    stream.end([
      { type: "response.created", response: { usage: {
        input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 30 },
        output_tokens_details: { reasoning_tokens: 2 }
      } } },
      { type: "response.in_progress", response: { usage: { input_tokens: 120 } } },
      { type: "response.completed", response: { usage: { input_tokens_details: { cache_write_tokens: 35 } } } }
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    let body = "";
    for await (const chunk of stream) body += chunk.toString();
    const events = sseDataFrames(body).map(frame => JSON.parse(frame));
    expect(events.find(event => event.type === "message_delta").usage).toEqual({
      input_tokens: 25, output_tokens: 7, cache_read_input_tokens: 60,
      cache_creation_input_tokens: 35, reasoning_tokens: 2, output_tokens_details: { thinking_tokens: 2 }
    });
  });

  it.each([false, true].flatMap(anthropic => ["full", "partial", "zero_tail"].map(kind => ({ anthropic, kind }))))(
    "anthropic=$anthropic kind=$kind", async ({ anthropic, kind }) => {
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(200, { "content-type": "text/event-stream" });
        const firstUsage = { input_tokens: 100, output_tokens: 0, input_tokens_details: { cached_tokens: 90 } };
        const finalUsage = kind === "full"
          ? { input_tokens: 110, output_tokens: 5, input_tokens_details: { cached_tokens: 90 } }
          : kind === "partial" ? { input_tokens: 110, output_tokens: 5 }
          : { input_tokens: 0, output_tokens: 5 };
        const events = [
          { type: "response.created", response: { id: "resp_partial", model: "synthetic", status: "in_progress", output: [], usage: firstUsage } },
          { type: "response.completed", response: { id: "resp_partial", model: "synthetic", status: "completed", output: [{ id: "msg_partial", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Synthetic answer" }] }], usage: finalUsage } }
        ];
        res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      });
      const app = await startApp(upstream.url, undefined, {
        claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: "" } }
      });
      const response = await postJson(app.url, anthropic ? "/anthropic/v1/messages" : "/v1/responses", {
        model: "synthetic", stream: true, max_tokens: 100,
        ...(anthropic ? { messages: [{ role: "user", content: "hello" }] } : { input: "hello" })
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain("Synthetic answer");
      if (anthropic) {
        const events = sseDataFrames(body).map(frame => JSON.parse(frame));
        const terminalUsage = events.find(event => event.type === "message_delta").usage;
        expect.soft(terminalUsage).toEqual({ input_tokens: kind === "zero_tail" ? 10 : 20, output_tokens: 5, cache_read_input_tokens: 90 });
      }
      const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
      const expectedInput = kind === "zero_tail" ? 100 : 110;
      expect(log.stream_outcome).toBe("success");
      expect.soft(log.cached_input_tokens).toBe(90);
      expect.soft(log.input_tokens).toBe(anthropic ? expectedInput - 90 : expectedInput);
      expect.soft(log.total_tokens).toBe(expectedInput + 5);
      const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
      expect.soft(stats.summary.input_tokens).toBe(expectedInput);
      expect.soft(stats.summary.total_tokens).toBe(expectedInput + 5);
    }
  );
});
