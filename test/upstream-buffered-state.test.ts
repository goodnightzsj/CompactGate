import type { RequestListener, ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { createCodexResponseTransform } from "../src/server/oauth-response.js";
import { sendBufferedUpstreamRequest, UpstreamRequestError,
  type BufferedUpstreamOptions, type BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { startUpstream } from "./helpers/server-test-utils.js";

const frame = (type: string, rest: Record<string, unknown> = {}) => `data: ${JSON.stringify({ type, ...rest })}\n\n`;
const created = frame("response.created", { response: { output: [] } });
const failed = frame("response.failed", { response: { status: "failed", output: [],
  error: { code: "invalid_encrypted_content", message: "Synthetic encrypted state rejected." } } });
const completed = frame("response.completed", { response: { id: "resp_synthetic", status: "completed", output: [] } });

async function buffered(handler: RequestListener, options: Partial<BufferedUpstreamOptions> = {}, signal?: AbortSignal) {
  const upstream = await startUpstream(handler);
  let settle!: (value: { result: unknown; headersSent: boolean }) => void;
  const settlement = new Promise<{ result: unknown; headersSent: boolean }>(resolve => { settle = resolve; });
  const proxy = await startUpstream(async (req, res) => {
    try {
      const result = await sendBufferedUpstreamRequest({ req, res, upstream: new URL(upstream.url), startedAt: performance.now(),
        timeoutMs: 2500, timeoutMessage: "Synthetic buffered deadline.", requestHeaders: {}, body: Buffer.alloc(0),
        extraResponseHeaders: {}, writeResponse: false, requireCompleteResponse: true, deferProviderStateStreamErrors: true, ...options });
      settle({ result, headersSent: res.headersSent });
      res.end("buffered caller finished");
    } catch (error) {
      settle({ result: error, headersSent: res.headersSent });
      res.writeHead(502).end();
    }
  });
  const client = fetch(proxy.url, { signal }).then(response => response.text()).catch(error => error);
  const observed = await settlement;
  const text = await client;
  expect(observed.headersSent).toBe(false);
  return { ...observed, text };
}

it.each([false, true].flatMap(adapt => ["early", "output", "tool", "bytes", "timer"].map(boundary => ({ adapt, boundary }))))(
  "bounds buffered state classification at $boundary with adapter=$adapt", async ({ boundary, adapt }) => {
  const prefix = boundary === "output" ? frame("response.output_text.delta", { delta: "visible" })
    : boundary === "tool" ? frame("response.output_item.added", { item: { type: "function_call", name: "write", call_id: "call_synthetic" } })
    : boundary === "bytes" ? ":" + "x".repeat(65536) + "\n\n" : created;
  const { result, text } = await buffered((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(prefix);
    if (boundary === "timer") {
      const timer = setTimeout(() => res.end(failed), 1100);
      res.once("close", () => clearTimeout(timer));
    } else res.end(failed);
  }, adapt ? { responseTransform: (status, headers) => createCodexResponseTransform(status, headers, false) } : {});
  expect(result).not.toBeInstanceOf(Error);
  const response = result as BufferedUpstreamResult;
  expect(response.responseBody.toString()).toBe(prefix + failed);
  expect(response.deferredProviderStateFailure?.code).toBe(boundary === "early" ? "invalid_encrypted_content" : undefined);
  expect(response.streamSummary?.sawFailedEvent).toBe(true);
  if (adapt) expect(JSON.parse(response.clientResponseBody!.toString())).toMatchObject({ status: "failed" });
  expect(text).toBe("buffered caller finished");
});

it.each([false, true])("preserves a buffered terminal on upstream reset with adapter=%s", async adapt => {
  let upstreamResponse: ServerResponse | undefined;
  const { result, text } = await buffered((_req, res) => {
    upstreamResponse = res;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(completed);
  }, {
    ...(adapt ? { responseTransform: (status, headers) => createCodexResponseTransform(status, headers, false) } : {}),
    onOpenAiSourceEvent: (_name, record) => {
      if (record?.type === "response.completed") setImmediate(() => upstreamResponse!.destroy());
    }
  });
  expect(result).toMatchObject({ status: 200, errorSummary: null, clientDisconnectPhase: "none", streamSummary: { sawCompletedEvent: true } });
  expect(text).toBe("buffered caller finished");
});

it.each(["timeout", "size", "cancel"])("releases buffered observation on %s", async boundary => {
  const abort = new AbortController();
  const { result } = await buffered((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(created);
  }, {
    timeoutMs: boundary === "timeout" ? 80 : 2500,
    ...(boundary === "size" ? { maxBufferedResponseBytes: 8 } : {}),
    responseTransform: (status, headers) => createCodexResponseTransform(status, headers, false),
    onOpenAiSourceEvent: () => { if (boundary === "cancel") abort.abort(); }
  }, abort.signal);
  expect(result).toBeInstanceOf(UpstreamRequestError);
  expect(result).toMatchObject({ details: { kind: boundary === "cancel" ? "client_cancel"
    : boundary === "timeout" ? "timeout" : "upstream_stream_incomplete" } });
});

it.each([false, true].flatMap(delimited => ["eof", "reset"].map(ending => ({ delimited, ending }))))(
  "finishes both buffered gate and adapter after $ending, delimited=$delimited", async ({ delimited, ending }) => {
    const payload = frame("response.output_text.delta", { delta: "Synthetic answer" }) + (delimited ? completed : completed.trimEnd());
    const { result, text } = await buffered((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (ending === "eof") res.end(payload);
      else res.write(payload, () => setImmediate(() => res.destroy()));
    }, { timeoutMs: 1000, responseTransform: (status, headers) => createCodexResponseTransform(status, headers, false) });
    expect(result).toMatchObject({ status: 200, errorSummary: null, streamSummary: { sawCompletedEvent: true } });
    expect(JSON.parse((result as BufferedUpstreamResult).clientResponseBody!.toString())).toMatchObject({ status: "completed" });
    expect(text).toBe("buffered caller finished");
  }
);
