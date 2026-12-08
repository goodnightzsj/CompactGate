import http from "node:http";
import { gzipSync, brotliCompressSync, zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { sendBufferedUpstreamRequest, classifyOpenAiUpstreamResult, type BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { listen, trackServer } from "./helpers/server-test-lifecycle.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";
import { createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";

it.each(["plain", "gzip", "br", "zstd"].flatMap(encoding => ["eof", "immediate", "delayed"].map(ending => ({ encoding, ending }))))(
  "keeps a complete $encoding terminal on upstream $ending", async ({ encoding, ending }) => {
  const prefix = Array.from({ length: 128 }, () => `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "x".repeat(1024) })}\n\n`).join("");
  const terminal = Buffer.from(prefix + 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');
  const payload = encoding === "gzip" ? gzipSync(terminal) : encoding === "br" ? brotliCompressSync(terminal)
    : encoding === "zstd" ? zstdCompressSync(terminal) : terminal;
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", ...(encoding === "plain" ? {} : { "content-encoding": encoding }) });
    if (ending === "eof") res.end(payload);
    else res.write(payload, () => ending === "delayed" ? setTimeout(() => res.destroy(), 20) : setImmediate(() => res.destroy()));
  });
  await listen(upstream);
  trackServer(upstream);
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  let settle!: (result: BufferedUpstreamResult | Error) => void;
  const completed = new Promise<BufferedUpstreamResult | Error>(resolve => { settle = resolve; });
  const proxy = http.createServer(async (req, res) => {
    try {
      settle(await sendBufferedUpstreamRequest({ req, res, upstream: new URL(`http://127.0.0.1:${address.port}`),
        startedAt: performance.now(), timeoutMs: 1000, timeoutMessage: "fixture timeout", requestHeaders: {}, body: Buffer.alloc(0),
        extraResponseHeaders: {}, writeResponse: false }));
    } catch (error) { settle(error instanceof Error ? error : new Error(String(error))); }
    res.end();
  });
  await listen(proxy);
  trackServer(proxy);
  const proxyAddress = proxy.address();
  if (!proxyAddress || typeof proxyAddress === "string") throw new Error("Expected TCP address");
  await (await fetch(`http://127.0.0.1:${proxyAddress.port}`, { signal: AbortSignal.timeout(2000) })).text();
  const result = await completed;
  if (result instanceof Error && "details" in result) {
    const details = result.details as { responseBody: Buffer; responseHeaders: http.IncomingHttpHeaders };
    expect(details.responseBody).toEqual(payload);
    const observer = createOpenAiStreamObserver(details.responseHeaders)!;
    observer.observe(details.responseBody);
    expect((await observer.finish()).sawCompletedEvent).toBe(true);
  }
  expect(result).not.toBeInstanceOf(Error);
  if (result instanceof Error) throw result;
  expect(result.responseBody).toEqual(payload);
  expect(classifyOpenAiUpstreamResult(result)).toBe("success");
});

it.each(["responses", "messages"].flatMap(client => ["plain", "zstd"].flatMap(encoding =>
  ["eof", "immediate", "delayed"].map(ending => ({ client, encoding, ending })))))(
  "HTTP $client retains successful $encoding completion after $ending", async ({ client, encoding, ending }) => {
    const events = client === "responses"
      ? [{ type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [], usage: { input_tokens: 2, output_tokens: 1 } } }]
      : [{ type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "fixture", content: [], usage: { input_tokens: 2, output_tokens: 0 } } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }];
    const output = Array.from({ length: 128 }, () => client === "responses"
      ? { type: "response.output_text.delta", delta: "x".repeat(1024) }
      : { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(1024) } });
    const ordered = client === "responses" ? [...output, ...events] : [events[0], { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ...output, { type: "content_block_stop", index: 0 }, ...events.slice(1)];
    const terminal = Buffer.from(ordered.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    const payload = encoding === "zstd" ? zstdCompressSync(terminal) : terminal;
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream", ...(encoding === "plain" ? {} : { "content-encoding": encoding }) });
      if (ending === "eof") res.end(payload);
      else res.write(payload, () => ending === "delayed" ? setTimeout(() => res.destroy(), 20) : setImmediate(() => res.destroy()));
    });
    const app = await startApp(upstream.url, upstream.url, { primary_failover: { auto_schedule: false },
      claude: { primary: { base_url: upstream.url, upstream_protocol: "anthropic_messages" } } });
    const requestPath = client === "responses" ? "/v1/responses" : "/anthropic/v1/messages";
    let response: Response | undefined;
    let clientError: unknown;
    try {
      response = await postJson(app.url, requestPath, client === "responses" ? { model: "fixture", input: "hello", stream: true }
        : { model: "fixture", max_tokens: 16, messages: [{ role: "user", content: "hello" }], stream: true });
      await response.arrayBuffer();
    } catch (error) { clientError = error; }
    const log = await waitForLogEntry(app.url, row => row.route === (client === "responses" ? "primary" : "claude"));
    expect({ clientStatus: response?.status ?? null, clientError: clientError instanceof Error ? clientError.message : null,
      logStatus: log.status, logOutcome: log.stream_outcome, logError: log.error_summary }).toEqual({
      clientStatus: 200, clientError: null, logStatus: 200, logOutcome: "success", logError: null
    });
  }
);

it.each(["responses", "messages"].flatMap(client => ["no-terminal", "bad-checksum"].flatMap(fault =>
  ["eof", "immediate"].map(ending => ({ client, fault, ending })))))(
  "HTTP $client keeps $fault unsuccessful with $ending", async ({ client, fault, ending }) => {
    const events = client === "responses"
      ? [{ type: "response.output_text.delta", delta: "Unfinished output" },
        ...(fault === "bad-checksum" ? [{ type: "response.completed", response: { status: "completed", output: [] } }] : [])]
      : [{ type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "fixture", content: [], usage: { input_tokens: 2, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Unfinished output" } },
        ...(fault === "bad-checksum" ? [{ type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }] : [])];
    const payload = gzipSync(Buffer.from(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")));
    if (fault === "bad-checksum") payload[payload.length - 8] ^= 0xff;
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      if (ending === "eof") res.end(payload);
      else res.write(payload, () => setImmediate(() => res.destroy()));
    });
    const app = await startApp(upstream.url, upstream.url, { primary_failover: { auto_schedule: false },
      claude: { primary: { base_url: upstream.url, upstream_protocol: "anthropic_messages" } } });
    const requestPath = client === "responses" ? "/v1/responses" : "/anthropic/v1/messages";
    try {
      const response = await postJson(app.url, requestPath, client === "responses" ? { model: "fixture", input: "hello", stream: true }
        : { model: "fixture", max_tokens: 16, messages: [{ role: "user", content: "hello" }], stream: true });
      await response.arrayBuffer();
    } catch { /* Broken source streams can close the client socket; the durable result still must fail. */ }
    const log = await waitForLogEntry(app.url, row => row.route === (client === "responses" ? "primary" : "claude"));
    expect(log.stream_outcome).not.toBe("success");
    expect(log.error_summary).toBeTruthy();
  }
);
