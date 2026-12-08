import { constants, gzipSync, zstdCompressSync } from "node:zlib";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { expect, it } from "vitest";
import { contentDecoder } from "../src/server/content-coding.js";
import { createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const compress = (text: string) => zstdCompressSync(text, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
const frame = (type: string, fields: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const responses = frame("response.completed", { response: {
  id: "resp_zstd_stream", status: "completed", output: [], model: "synthetic",
  usage: { input_tokens: 5, output_tokens: 3 }
} });
const messages = frame("message_start", { message: {
  id: "msg_zstd_stream", type: "message", role: "assistant", content: [], model: "synthetic",
  usage: { input_tokens: 5, output_tokens: 0 }
} }) + frame("content_block_start", { index: 0, content_block: { type: "text", text: "synthetic answer" } }) +
  frame("content_block_stop", { index: 0 }) + frame("message_delta", {
    delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 }
  }) + frame("message_stop", {});

it.each([false, true])("decodes both complete frames, coalesced=%s", async coalesced => {
  const decoding = contentDecoder("zstd")!;
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    decoding.stream.on("data", chunk => chunks.push(chunk));
    decoding.stream.once("error", reject);
    decoding.stream.once("end", resolve);
  });
  const first = compress("first");
  const last = compress("second");
  if (coalesced) decoding.stream.end(Buffer.concat([first, last]));
  else { decoding.stream.write(first); decoding.stream.end(last); }
  await done;
  expect(Buffer.concat(chunks).toString()).toBe("firstsecond");
});

it.each([false, true])("checks later frame checksum, coalesced=%s", async coalesced => {
  const observer = createOpenAiStreamObserver({ "content-type": "text/event-stream", "content-encoding": "zstd" })!;
  const first = compress(responses);
  const last = compress(": footer\n\n");
  last[last.length - 1] ^= 0xff;
  if (coalesced) observer.observe(Buffer.concat([first, last]));
  else { observer.observe(first); observer.observe(last); }
  const result = await observer.finish();
  expect(result.sawCompletedEvent).toBe(true);
  expect(result.decodeError).toBe(true);
});

it("decodes empty, skippable and data frames across every byte split", async () => {
  const encoded = Buffer.concat([compress(""), compress("first"), Buffer.from("502a4d1802000000abcd", "hex"), compress("second")]);
  for (let split = 0; split <= encoded.length; split++) {
    const decoding = contentDecoder("zstd")!;
    const chunks: Buffer[] = [];
    await pipeline(Readable.from([encoded.subarray(0, split), encoded.subarray(split)]), decoding.stream,
      new Writable({ write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); callback(); } }));
    expect(Buffer.concat(chunks).toString()).toBe("firstsecond");
  }
});

it("keeps all stacked-encoding output through a slow consumer", async () => {
  const text = "synthetic streaming payload".repeat(4096);
  const encoded = gzipSync(Buffer.concat(Array.from({ length: 32 }, () => compress(text))));
  const decoding = contentDecoder("zstd, gzip")!;
  const chunks: Buffer[] = [];
  await pipeline(Readable.from([encoded]), decoding.stream, new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); setImmediate(callback); }
  }));
  expect(Buffer.concat(chunks).toString()).toBe(text.repeat(32));
});

it("retains a queued second-frame checksum error when cancelled after the terminal", async () => {
  const observer = createOpenAiStreamObserver({ "content-type": "text/event-stream", "content-encoding": "zstd" })!;
  const last = compress(": footer\n\n");
  last[last.length - 1] ^= 0xff;
  observer.observe(Buffer.concat([compress(responses), last]));
  expect(await observer.finish("cancel")).toMatchObject({ sawCompletedEvent: true, decodeError: true });
});

it.each([false, true].flatMap(anthropic => [false, true].map(coalesced => ({ anthropic, coalesced }))))(
  "delivers valid compressed SSE and records success: $anthropic/$coalesced", async ({ anthropic, coalesced }) => {
    const wire = anthropic ? messages : responses;
    const encoded = coalesced ? Buffer.concat([compress(": heartbeat\n\n"), compress(wire)]) : compress(wire);
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "zstd" });
      res.end(encoded);
    });
    const app = await startApp(upstream.url, undefined, { claude: { primary: { base_url: upstream.url } } });
    const response = await postJson(app.url, anthropic ? "/anthropic/v1/messages" : "/v1/responses", {
      model: "synthetic", stream: true, max_tokens: 100,
      ...(anthropic ? { messages: [{ role: "user", content: "hello" }] } : { input: "hello" })
    });
    const text = await response.text();
    if (anthropic) expect.soft(text).toContain("synthetic answer");
    const row = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(row).toMatchObject({ stream_outcome: "success", input_tokens: 5, output_tokens: 3 });
  }
);
