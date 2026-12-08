import { randomBytes } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import * as coding from "../src/server/content-coding.js";
import { sendBufferedUpstreamRequest, type BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { listen, trackServer } from "./helpers/server-test-lifecycle.js";
import { startApp, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each([{ count: 32, delayMs: 0, fullRoute: false }, { count: 128, delayMs: 0, fullRoute: false },
  { count: 384, delayMs: 0, fullRoute: false }, { count: 128, delayMs: 2, fullRoute: false },
  { count: 128, delayMs: 0, fullRoute: true }, { count: 128, delayMs: 2, fullRoute: true },
  { count: 128, delayMs: 0, fullRoute: false, transformed: true }, { count: 128, delayMs: 2, fullRoute: false, transformed: true },
  { count: 128, delayMs: 0, fullRoute: false, transformed: true, slowClient: true }])(
  "bounds both decoder queues: $count members, $delayMs ms pacing, route=$fullRoute, transform=$transformed, slow=$slowClient", async ({ count, delayMs, fullRoute, transformed, slowClient }) => {
  const frame = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: randomBytes(24 * 1024).toString("base64") })}\n\n`;
  const member = gzipSync(frame);
  const terminal = gzipSync('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');
  const target = http.createServer(async (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    for (let index = 0; index < count; index++) {
      if (!res.write(member)) await once(res, "drain");
      if (delayMs) await delay(delayMs);
    }
    res.end(terminal);
  });
  await listen(target);
  trackServer(target);
  const address = target.address();
  if (!address || typeof address === "string") throw new Error("Expected synthetic TCP target");
  let peakQueue = 0;
  let largestChunk = 0;
  let highWaterMark = 0;
  let writesWhileBackpressured = 0;
  const decode = coding.contentDecoder;
  const decoderSpy = vi.spyOn(coding, "contentDecoder").mockImplementation((...args) => {
    const decoder = decode(...args);
    if (decoder) {
      highWaterMark = decoder.stream.writableHighWaterMark;
      const write = decoder.stream.write.bind(decoder.stream);
      vi.spyOn(decoder.stream, "write").mockImplementation(((...call: Parameters<typeof write>) => {
        if (decoder.stream.writableNeedDrain) writesWhileBackpressured++;
        largestChunk = Math.max(largestChunk, (call[0] as Buffer).byteLength);
        const accepted = write(...call);
        peakQueue = Math.max(peakQueue, decoder.stream.writableLength);
        return accepted;
      }) as typeof write);
    }
    return decoder;
  });
  let settle!: (value: BufferedUpstreamResult | Error) => void;
  const settlement = new Promise<BufferedUpstreamResult | Error>(resolve => { settle = resolve; });
  let sinkBackpressureWrites = 0;
  let peakSinkQueue = 0;
  let sinkBudget = 0;
  const proxy = http.createServer(async (req, res) => {
    if (slowClient) {
      const write = res.write.bind(res);
      vi.spyOn(res, "write").mockImplementation(((...call: Parameters<typeof write>) => {
        if (res.writableNeedDrain) sinkBackpressureWrites++;
        sinkBudget = Math.max(sinkBudget, res.writableHighWaterMark + (call[0] as Buffer).byteLength);
        const accepted = write(...call);
        peakSinkQueue = Math.max(peakSinkQueue, res.writableLength);
        return accepted;
      }) as typeof write);
    }
    try {
      settle(await sendBufferedUpstreamRequest({ req, res, upstream: new URL(`http://127.0.0.1:${address.port}`),
        requestHeaders: {}, body: Buffer.alloc(0), extraResponseHeaders: {}, startedAt: performance.now(),
        timeoutMs: 5000, timeoutMessage: "Synthetic measurement deadline",
        responseTransform: transformed ? (_status, headers) => ({
          stream: new PassThrough(), responseHeaders: headers, streamProtocol: "openai"
        }) : undefined }));
    } catch (error) { settle(error as Error); res.destroy(); }
  });
  let localUrl: string;
  if (fullRoute) {
    const app = await startApp(`http://127.0.0.1:${address.port}`, undefined, { primary_failover: { auto_schedule: false } });
    localUrl = app.url;
  } else {
    await listen(proxy);
    trackServer(proxy);
    const local = proxy.address();
    if (!local || typeof local === "string") throw new Error("Expected synthetic proxy address");
    localUrl = `http://127.0.0.1:${local.port}`;
  }
  const started = performance.now();
  try {
    const received = await new Promise<number>((resolve, reject) => {
      const request = http.request(`${localUrl}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" } }, response => {
        let bytes = 0;
        response.on("data", chunk => {
          bytes += chunk.length;
          if (slowClient) { response.pause(); setTimeout(() => response.resume(), 2); }
        });
        response.once("end", () => resolve(bytes));
        response.once("error", reject);
      }).once("error", reject);
      request.end(JSON.stringify({ model: "fixture", input: "hello", stream: true }));
    });
    if (fullRoute) {
      const log = await waitForLogEntry(localUrl, row => row.route === "primary");
      expect(log).toMatchObject({ status: 200, stream_outcome: "success", error_summary: null });
    } else {
      const result = await settlement;
      expect(result).toMatchObject({ status: 200, streamSummary: { sawCompletedEvent: true, eventCount: count + 1, decodeError: false } });
      if (transformed) expect(result).toMatchObject({ clientStreamSummary: { sawCompletedEvent: true, eventCount: count + 1, decodeError: false } });
    }
    process.stdout.write(`${JSON.stringify({ members: count, delayMs, fullRoute, transformed, slowClient, wireBytes: received, decodedBytes: frame.length * count, peakQueue,
      highWaterMark, largestChunk, writesWhileBackpressured, elapsedMs: Math.round(performance.now() - started) })}\n`);
    expect(received).toBe(member.length * count + terminal.length);
    expect(writesWhileBackpressured).toBe(0);
    expect(peakQueue, "Observer budget: high-water mark plus one accepted chunk").toBeLessThanOrEqual(highWaterMark + largestChunk);
    if (slowClient) {
      expect(sinkBudget).toBeGreaterThan(0);
      expect(sinkBackpressureWrites).toBe(0);
      expect(peakSinkQueue).toBeLessThanOrEqual(sinkBudget);
    }
  } finally {
    decoderSpy.mockRestore();
    vi.restoreAllMocks();
  }
});

it.each([false, true].flatMap(buffered => [false, true].map(transformed => ({ buffered, transformed }))))(
  "finishes forwarding and buffering after early decoder failure (buffered=$buffered, transformed=$transformed)", async ({ buffered, transformed }) => {
    const first = Buffer.from("invalid gzip prefix");
    const tail = Buffer.from("synthetic retained tail");
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      res.write(first);
      const timer = setTimeout(() => res.end(tail), 30);
      res.once("close", () => clearTimeout(timer));
    });
    await listen(upstream);
    trackServer(upstream);
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Expected synthetic upstream");
    let settle!: (result: BufferedUpstreamResult | Error) => void;
    const settlement = new Promise<BufferedUpstreamResult | Error>(resolve => { settle = resolve; });
    const proxy = http.createServer(async (req, res) => {
      try {
        settle(await sendBufferedUpstreamRequest({ req, res, upstream: new URL(`http://127.0.0.1:${address.port}`),
          startedAt: performance.now(), timeoutMs: 1000, timeoutMessage: "synthetic deadline",
          body: Buffer.alloc(0), requestHeaders: {}, extraResponseHeaders: {}, writeResponse: !buffered,
          responseTransform: transformed ? (_status, headers) => ({
            stream: new PassThrough(), responseHeaders: headers, streamProtocol: "openai"
          }) : undefined }));
      } catch (error) { settle(error as Error); }
      finally { if (!res.destroyed) res.end(); }
    });
    await listen(proxy);
    trackServer(proxy);
    const local = proxy.address();
    if (!local || typeof local === "string") throw new Error("Expected synthetic proxy");
    const received = await new Promise<Buffer>((resolve, reject) => {
      http.get(`http://127.0.0.1:${local.port}`, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(chunk));
        res.once("end", () => resolve(Buffer.concat(chunks)));
        res.once("error", reject);
      }).once("error", reject);
    });
    const result = await settlement;
    expect(result).not.toBeInstanceOf(Error);
    expect(result).toMatchObject({ responseBody: Buffer.concat([first, tail]), streamSummary: { decodeError: true } });
    if (transformed) expect(result).toMatchObject({ clientResponseBody: Buffer.concat([first, tail]), clientStreamSummary: { decodeError: true } });
    expect(received).toEqual(buffered ? Buffer.alloc(0) : Buffer.concat([first, tail]));
  });
