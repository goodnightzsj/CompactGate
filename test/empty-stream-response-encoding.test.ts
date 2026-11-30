import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const codings: Array<[string, (bytes: Buffer) => Buffer]> = [
  ["identity", b => b], ["gzip", gzipSync], ["br", brotliCompressSync], ["deflate", deflateSync],
  ["gzip, br", b => brotliCompressSync(gzipSync(b))], ["br, gzip", b => gzipSync(brotliCompressSync(b))],
  ["zstd", zstdCompressSync], ["", zstdCompressSync], ["unknown", b => b]
];

describe("empty upstream stream error detection", () => {
  it.each(codings.flatMap(([coding, encode]) => [true, false].map(retryable => ({ coding, encode, retryable }))))(
    "coding=$coding, retryable=$retryable", async ({ coding, encode, retryable }) => {
      let attempts = 0;
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        if (++attempts === 1) {
          res.writeHead(500, { "content-type": "application/json", ...(coding ? { "content-encoding": coding } : {}) });
          res.end(encode(Buffer.from(JSON.stringify({ error: { type: retryable ? "upstream_stream_error" : "service_error" } }))));
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');
        }
      });
      const app = await startApp(upstream.url);
      const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello", stream: true });
      await response.arrayBuffer();
      const retried = retryable && coding !== "unknown";
      expect({ status: response.status, attempts }).toEqual({ status: retried ? 200 : 500, attempts: retried ? 2 : 1 });
    });
});
