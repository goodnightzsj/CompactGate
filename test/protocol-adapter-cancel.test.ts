import { describe, expect, it } from "vitest";
import { createCodexResponseTransform } from "../src/server/oauth-response.js";
import { createResponsesToAnthropicResponseTransform } from "../src/server/protocol-stream.js";
import { classifyAnthropicUpstreamResult, classifyOpenAiUpstreamResult, sendBufferedUpstreamRequest, type BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { captureBody, startUpstream } from "./helpers/server-test-utils.js";

describe("identity-only adapter cancellation controls", () => {
  it.each([
    { kind: "responses", stream: true, anthropic: true },
    ...[false, true].flatMap(stream => [false, true].map(anthropic => ({ kind: "codex", stream, anthropic })))
  ])("$kind stream=$stream anthropic=$anthropic", async ({ kind, stream, anthropic }) => {
    const event = { type: kind === "codex" ? "response.done" : "response.completed", response: { id: "resp_synthetic", model: "synthetic", status: "completed", output: [{ id: "msg_synthetic", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Synthetic full answer" }] }], usage: { input_tokens: 5, output_tokens: 3 } } };
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      const timer = setTimeout(() => res.end(), 500);
      res.once("close", () => clearTimeout(timer));
    });
    let settle!: (value: BufferedUpstreamResult | Error) => void;
    const settled = new Promise<BufferedUpstreamResult | Error>(resolve => { settle = resolve; });
    const proxy = await startUpstream(async (req, res) => {
      try {
        settle(await sendBufferedUpstreamRequest({ req, res, upstream: new URL(upstream.url), startedAt: performance.now(), timeoutMs: 1500, timeoutMessage: "synthetic timeout", requestHeaders: {}, body: Buffer.alloc(0), extraResponseHeaders: {}, responseTransform: kind === "codex"
          ? (status, headers) => createCodexResponseTransform(status, headers, stream, anthropic)
          : createResponsesToAnthropicResponseTransform }));
      } catch (error) { settle(error as Error); res.destroy(); }
    });
    const response = await fetch(proxy.url);
    const reader = response.body!.getReader();
    let received = "";
    const terminal = stream ? anthropic ? '"type":"message_stop"' : '"type":"response.completed"' : '"output_tokens":3';
    while (!received.includes(terminal)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Missing translated terminal");
      received += new TextDecoder().decode(chunk.value);
    }
    await reader.cancel();
    const result = await settled;
    if (result instanceof Error) throw result;
    expect(result.clientDisconnectPhase).toBe("after_terminal");
    expect(result.errorSummary).toBeNull();
    const clientResult = { ...result, streamSummary: result.clientStreamSummary ?? null };
    expect((anthropic ? classifyAnthropicUpstreamResult : classifyOpenAiUpstreamResult)(clientResult)).toBe("success");
  });
});
