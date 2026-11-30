import { constants, gzipSync, zstdCompressSync } from "node:zlib";
import { finished } from "node:stream/promises";
import { describe, expect, it } from "vitest";
import { createAnthropicPassthroughResponseTransform } from "../src/server/protocol-stream.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const body = [
  { type: "message_start", message: { id: "msg_synthetic", model: "synthetic", role: "assistant", type: "message", content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Synthetic complete answer" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
  { type: "message_stop" }
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

describe("Anthropic passthrough compressed cancellation", () => {
  it.each(["gzip", "zstd"].flatMap(encoding => [false, true].map(corrupt => ({ encoding, corrupt }))
  ))("processes a queued $encoding footer before cancellation, corrupt=$corrupt", async ({ encoding, corrupt }) => {
    const encoded = encoding === "gzip" ? gzipSync(body)
      : zstdCompressSync(body, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
    const footerSize = encoding === "gzip" ? 8 : 4;
    const adapter = createAnthropicPassthroughResponseTransform(200, {
      "content-type": "text/event-stream", "content-encoding": encoding
    })!;
    const complete = finished(adapter.stream).then(() => null, (error: Error) => error);
    let received = "";
    adapter.stream.on("data", chunk => { received += chunk.toString(); });
    adapter.stream.write(encoded.subarray(0, -footerSize));
    await expect.poll(() => received.includes('"type":"message_stop"')).toBe(true);
    const footer = Buffer.from(encoded.subarray(-footerSize));
    if (corrupt) footer[0] ^= 0xff;
    adapter.stream.write(footer);
    adapter.cancelAfterTerminal!();
    const error = await complete;
    if (corrupt) expect(error?.message).toMatch(encoding === "gzip" ? /incorrect data check/ : /checksum/i);
    else expect(error).toBeNull();
  });

  it.each(["identity_cancel", "gzip_complete", "gzip_cancel"])("keeps completed %s successful", async mode => {
    const encoded = gzipSync(body);
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream", ...(mode.startsWith("gzip") ? { "content-encoding": "gzip" } : {}) });
      if (mode === "gzip_complete") res.end(encoded);
      else {
        res.write(mode.startsWith("gzip") ? encoded.subarray(0, -8) : body);
        const timer = setTimeout(() => res.end(mode.startsWith("gzip") ? encoded.subarray(-8) : undefined), 500);
        res.once("close", () => clearTimeout(timer));
      }
    });
    const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url } } });
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", messages: [{ role: "user", content: "hello" }], stream: true, max_tokens: 100 });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let received = "";
    while (!received.includes('"type":"message_stop"')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Missing message_stop");
      received += new TextDecoder().decode(chunk.value);
    }
    if (mode.endsWith("cancel")) await reader.cancel();
    else while (!(await reader.read()).done) { /* Drain the complete control. */ }
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect.soft(log.stream_terminal_event).toBe("message_stop");
    expect.soft(log.stream_outcome).toBe("success");
    expect.soft(log.error_summary).toBeNull();
    if (mode.endsWith("cancel")) expect.soft(log.client_disconnect_phase).toBe("after_terminal");
  });

  it.each(["corrupt", "missing"])("preserves actual %s footer failure", async failure => {
    const encoded = gzipSync(body);
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      res.write(encoded.subarray(0, -8));
      const trailer = Buffer.from(encoded.subarray(-8));
      trailer[0] ^= 0xff;
      const timer = setTimeout(() => res.end(failure === "corrupt" ? trailer : undefined), 30);
      res.once("close", () => clearTimeout(timer));
    });
    const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url } } });
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", messages: [{ role: "user", content: "hello" }], stream: true, max_tokens: 100 });
    await response.text().catch(() => undefined);
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(entry.stream_outcome).toBe("upstream_stream_incomplete");
    expect(entry.error_summary).toMatch(failure === "corrupt" ? /incorrect data check/ : /unexpected end of file/);
  });
});
