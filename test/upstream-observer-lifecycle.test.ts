import http from "node:http";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import * as coding from "../src/server/content-coding.js";
import { sendBufferedUpstreamRequest, type BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { listen, trackServer } from "./helpers/server-test-lifecycle.js";

it.each(["source", "client", "gate"].flatMap(target => ["eof", "cancel", "cancel-after-terminal", "timeout"].map(mode => ({ target, mode }))))(
  "releases compressed $target observation after $mode", async ({ target, mode }) => {
  const decode = vi.spyOn(coding, "contentDecoder");
  const upstream = http.createServer((req, res) => {
    req.resume();
    const event = mode === "eof" || mode === "cancel-after-terminal"
      ? { type: "response.completed", response: { status: "completed", output: [] } }
      : { type: "response.output_text.delta", delta: "synthetic answer" };
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    const body = gzipSync(`data: ${JSON.stringify(event)}\n\n`);
    if (mode === "eof") res.end(body);
    else res.write(mode === "cancel-after-terminal" ? body.subarray(0, -8) : body);
  });
  await listen(upstream);
  trackServer(upstream);
  const upstreamAddress = upstream.address();
  if (!upstreamAddress || typeof upstreamAddress === "string") throw new Error("Expected TCP address");
  let settle!: (value: BufferedUpstreamResult | Error) => void;
  const settlement = new Promise<BufferedUpstreamResult | Error>(resolve => { settle = resolve; });
  const proxy = http.createServer(async (req, res) => {
    try {
      settle(await sendBufferedUpstreamRequest({
        req, res, upstream: new URL(`http://127.0.0.1:${upstreamAddress.port}`),
        requestHeaders: {}, body: Buffer.alloc(0), extraResponseHeaders: {},
        deferProviderStateStreamErrors: target === "gate",
        responseTransform: target === "client" ? (_status, headers) => ({
          stream: new PassThrough(), responseHeaders: headers, streamProtocol: "openai"
        }) : undefined,
        startedAt: performance.now(), timeoutMs: 300, timeoutMessage: "synthetic deadline"
      }));
    } catch (error) { settle(error instanceof Error ? error : new Error(String(error))); }
    finally { if (!res.destroyed) res.end(); }
  });
  await listen(proxy);
  trackServer(proxy);
  const proxyAddress = proxy.address();
  if (!proxyAddress || typeof proxyAddress === "string") throw new Error("Expected TCP address");
  try {
    const response = await fetch(`http://127.0.0.1:${proxyAddress.port}`, { signal: AbortSignal.timeout(1500) });
    const reader = response.body!.getReader();
    expect((await reader.read()).value!.byteLength).toBeGreaterThan(0);
    if (mode === "cancel" || mode === "cancel-after-terminal") await reader.cancel();
    const result = await settlement;
    if (mode === "eof" || mode === "cancel-after-terminal") expect(result).not.toBeInstanceOf(Error);
    else expect(result).toMatchObject({ details: { kind: mode === "cancel" ? "client_cancel" : "timeout" } });
    if (mode === "cancel-after-terminal") expect(result).toMatchObject({
      clientDisconnectPhase: "after_terminal", streamSummary: { sawCompletedEvent: true, decodeError: false }
    });
    await reader.cancel().catch(() => undefined);
    expect(decode.mock.results).toHaveLength(target === "source" ? 1 : 2);
    for (const result of decode.mock.results) {
      await expect.poll(() => result.value!.stream.destroyed, { timeout: 150 }).toBe(true);
    }
  } finally {
    for (const result of decode.mock.results) if (result.type === "return") result.value?.stream.destroy();
    decode.mockRestore();
  }
});

it("stops queued decompression work when the client cancels before terminal", async () => {
  const decode = vi.spyOn(coding, "contentDecoder");
  const frame = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "synthetic ".repeat(20) })}\n\n`;
  const body = gzipSync(frame.repeat(100_000));
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    res.write(body);
  });
  await listen(upstream);
  trackServer(upstream);
  const target = upstream.address();
  if (!target || typeof target === "string") throw new Error("Expected TCP address");
  let observed = 0;
  let settle!: (value: unknown) => void;
  const settlement = new Promise(resolve => { settle = resolve; });
  const proxy = http.createServer(async (req, res) => {
    try {
      settle(await sendBufferedUpstreamRequest({
        req, res, upstream: new URL(`http://127.0.0.1:${target.port}`),
        requestHeaders: {}, body: Buffer.alloc(0), extraResponseHeaders: {},
        startedAt: performance.now(), timeoutMs: 2000, timeoutMessage: "synthetic deadline",
        onOpenAiSourceEvent: () => { observed++; }
      }));
    } catch (error) { settle(error); }
    finally { if (!res.destroyed) res.end(); }
  });
  await listen(proxy);
  trackServer(proxy);
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  try {
    await new Promise<void>((resolve, reject) => {
      const request = http.get(`http://127.0.0.1:${address.port}`, response => {
        response.once("data", () => { response.destroy(); resolve(); });
      });
      request.once("error", reject);
    });
    expect(await settlement).toMatchObject({ details: { kind: "client_cancel" } });
    const atSettlement = observed;
    await delay(100);
    console.info({ atSettlement, afterCancellation: observed, wireBytes: body.length, decodedBytes: frame.length * 100_000 });
    expect(observed).toBe(atSettlement);
  } finally {
    for (const result of decode.mock.results) if (result.type === "return") result.value?.stream.destroy();
    decode.mockRestore();
  }
});
