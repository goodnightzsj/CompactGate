import http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createAnthropicToResponsesCompactionResponseTransform } from "../src/server/protocol-stream.js";
import {
  sendOpenAiUpstreamRequest, writeBufferedUpstreamResult,
  type BufferedUpstreamResult, type OpenAiUpstreamOptions
} from "../src/server/upstream-client.js";
import { listen, trackServer } from "./helpers/server-test-lifecycle.js";
import { startUpstream } from "./helpers/server-test-utils.js";

const retries: Record<string, Partial<OpenAiUpstreamOptions>> = {
  status: { retryHttpStatuses: [502, 503, 504], maxHttpStatusRetries: 3 },
  empty: { retryEmptyStreamError: true }
};
const owners: Record<string, Partial<OpenAiUpstreamOptions>> = {
  transport: {}, recovery: { deferHttpErrors: true }, caller: { writeResponse: false }
};
const cases = [
  { status: 500, type: "text/plain", body: "synthetic relay failure" },
  { status: 529, type: "application/json", body: '{"type":"error","error":{"type":"overloaded_error","message":"synthetic overload"}}' }
];

describe("deferred retry response delivery", () => {
  it.each(Object.keys(retries).flatMap(retry => Object.keys(owners).flatMap(owner =>
    cases.map(response => ({ retry, owner, ...response }))))) (
    "$retry retry / $owner delivery / HTTP $status", async ({ retry, owner, status, type, body }) => {
      let attempts = 0;
      const upstream = await startUpstream((_req, res) => {
        attempts++;
        res.writeHead(status, { "content-type": type });
        res.end(body);
      });
      const transform = vi.fn(createAnthropicToResponsesCompactionResponseTransform);
      let result: BufferedUpstreamResult | undefined;
      const proxy = http.createServer(async (req, res) => {
        result = await sendOpenAiUpstreamRequest({
          req, res, upstream: new URL(upstream.url), startedAt: performance.now(), timeoutMs: 2000,
          timeoutMessage: "synthetic timeout", requestHeaders: {}, body: Buffer.alloc(0),
          extraResponseHeaders: {}, responseTransform: transform, ...retries[retry], ...owners[owner]
        });
        if (owner !== "transport") {
          expect(res.headersSent).toBe(false);
          writeBufferedUpstreamResult(res, result, {});
        }
      });
      trackServer(proxy);
      await listen(proxy);
      const address = proxy.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address.");
      const response = await fetch(`http://127.0.0.1:${address.port}/`);
      const text = await response.text();
      await expect.poll(() => result).toBeDefined();
      expect(response.status).toBe(status);
      expect(attempts).toBe(1);
      expect(result!.responseBody.toString()).toBe(body);
      expect(result!.responseHeaders["content-type"]).toBe(type);
      expect(transform).toHaveBeenCalledTimes(owner === "transport" ? 1 : 0);
      if (owner === "transport") {
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(JSON.parse(text)).toMatchObject({ error: { message: expect.stringContaining("synthetic") } });
        expect(result!.clientResponseBody?.toString()).toBe(text);
      } else {
        expect(text).toBe(body);
        expect(result!.clientResponseBody).toBeNull();
      }
    }
  );

  it.each([400, 500, 200])("transforms the final HTTP %i once after a retry", async status => {
    let attempts = 0;
    const body = status === 200
      ? '{"id":"msg_synthetic","type":"message","role":"assistant","content":[{"type":"compaction","content":"synthetic summary"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":2}}'
      : '{"type":"error","error":{"type":"api_error","message":"synthetic failure"}}';
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(++attempts === 1 ? 503 : status, { "content-type": "application/json", "retry-after": "0" });
      res.end(attempts === 1 ? '{"error":"retry"}' : body);
    });
    const transform = vi.fn(createAnthropicToResponsesCompactionResponseTransform);
    const proxy = http.createServer(async (req, res) => {
      await sendOpenAiUpstreamRequest({
        req, res, upstream: new URL(upstream.url), startedAt: performance.now(), timeoutMs: 2000,
        timeoutMessage: "synthetic timeout", requestHeaders: {}, body: Buffer.alloc(0),
        extraResponseHeaders: {}, responseTransform: transform, ...retries.status
      });
    });
    trackServer(proxy);
    await listen(proxy);
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address.");
    const response = await fetch(`http://127.0.0.1:${address.port}/`);
    const json = await response.json();
    expect(response.status).toBe(status);
    expect(attempts).toBe(2);
    expect(transform).toHaveBeenCalledTimes(1);
    expect(json).toMatchObject(status === 200
      ? { output: [expect.objectContaining({ type: "compaction" })] }
      : { error: { message: "synthetic failure" } });
  });

  it.each(Object.keys(retries))("adapts a bounded %s retry error without retrying a truncated response", async retry => {
    let attempts = 0;
    const upstream = await startUpstream((_req, res) => {
      attempts++;
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("x".repeat(4096));
    });
    const proxy = http.createServer(async (req, res) => {
      await sendOpenAiUpstreamRequest({
        req, res, upstream: new URL(upstream.url), startedAt: performance.now(), timeoutMs: 2000,
        timeoutMessage: "synthetic timeout", requestHeaders: {}, body: Buffer.alloc(0),
        extraResponseHeaders: {}, maxBufferedResponseBytes: 1024,
        responseTransform: createAnthropicToResponsesCompactionResponseTransform, ...retries[retry]
      });
    });
    trackServer(proxy);
    await listen(proxy);
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address.");
    const response = await fetch(`http://127.0.0.1:${address.port}/`);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining("buffer limit") } });
    expect(attempts).toBe(1);
  });
});
