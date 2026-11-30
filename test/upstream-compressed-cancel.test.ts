import { constants, gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createAnthropicStreamObserver, createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const body = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Synthetic answer"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_cancel","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":3}}}\n\n';

describe("semantic completion before compressed transport EOF", () => {
  it.each(["openai", "anthropic"].flatMap(protocol => ["gzip", "zstd"].flatMap(encoding =>
    [false, true].map(corrupt => ({ protocol, encoding, corrupt })))))(
    "preserves queued errors when stopping $protocol $encoding observation, corrupt=$corrupt", async ({ protocol, encoding, corrupt }) => {
      const text = protocol === "openai" ? body : 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
      const encoded = encoding === "gzip" ? gzipSync(text)
        : zstdCompressSync(text, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
      const footerSize = encoding === "gzip" ? 8 : 4;
      const observer = (protocol === "openai" ? createOpenAiStreamObserver : createAnthropicStreamObserver)({
        "content-type": "text/event-stream", "content-encoding": encoding
      })!;
      observer.observe(encoded.subarray(0, -footerSize));
      await expect.poll(() => observer.snapshot().sawCompletedEvent).toBe(true);
      if (corrupt) {
        const trailer = Buffer.from(encoded.subarray(-footerSize));
        trailer[0] ^= 0xff;
        observer.observe(trailer);
      }
      expect(await observer.finish("cancel")).toMatchObject({ sawCompletedEvent: true, decodeError: corrupt });
    }
  );

  it.each(["identity_cancel", "gzip_complete", "gzip_cancel"])("classifies %s from the observed upstream and cancellation", async mode => {
    const encoded = gzipSync(body);
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream", ...(mode.startsWith("gzip") ? { "content-encoding": "gzip" } : {}) });
      if (mode === "gzip_complete") res.end(encoded);
      else {
        res.write(mode.startsWith("gzip") ? encoded.subarray(0, -8) : body);
        const trailer = Buffer.from(encoded.subarray(-8));
        // The upstream intends to send a valid gzip footer; cancellation can
        // arrive before the delayed transport tail, as on a normal live stream.
        const timer = setTimeout(() => res.end(mode.startsWith("gzip") ? trailer : undefined), 200);
        res.once("close", () => clearTimeout(timer));
      }
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello", stream: true });
    const reader = response.body!.getReader();
    let received = "";
    while (!received.includes('"status":"completed"')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Missing synthetic completion");
      received += new TextDecoder().decode(chunk.value);
    }
    if (mode.endsWith("cancel")) await reader.cancel();
    else while (!(await reader.read()).done) { /* Drain the complete gzip control. */ }
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect.soft(log.stream_terminal_event).toBe("response.completed");
    expect.soft(log.stream_outcome).toBe("success");
    expect.soft(log.error_summary).toBeNull();
    if (mode.endsWith("cancel")) expect.soft(log.client_disconnect_phase).toBe("after_terminal");
  });
});
