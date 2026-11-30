import http from "node:http";
import type { Socket } from "node:net";
import { expect, it } from "vitest";
import { classifyOpenAiUpstreamResult, sendBufferedUpstreamRequest, UpstreamRequestError, type BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { listen, trackServer } from "./helpers/server-test-lifecycle.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each(["in_progress", "completed", "failed", "incomplete"])("preserves %s on an actual upstream TCP reset", async status => {
  let socket: Socket | undefined;
  const event = { type: status === "in_progress" ? "response.created" : `response.${status}`, response: { status } };
  const upstream = http.createServer((req, res) => {
    req.resume();
    socket = req.socket;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  await listen(upstream);
  trackServer(upstream);
  const upstreamAddress = upstream.address();
  if (!upstreamAddress || typeof upstreamAddress === "string") throw new Error("Missing upstream port.");
  let settle!: (value: BufferedUpstreamResult | Error) => void;
  const settlement = new Promise<BufferedUpstreamResult | Error>(resolve => { settle = resolve; });
  const proxy = http.createServer(async (req, res) => {
    try {
      settle(await sendBufferedUpstreamRequest({
        req, res, upstream: new URL(`http://127.0.0.1:${upstreamAddress.port}`), startedAt: performance.now(),
        timeoutMs: 1000, timeoutMessage: "Synthetic reset deadline.", requestHeaders: {}, body: Buffer.alloc(0), extraResponseHeaders: {}
      }));
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)));
      res.destroy();
    }
  });
  await listen(proxy);
  trackServer(proxy);
  const proxyAddress = proxy.address();
  if (!proxyAddress || typeof proxyAddress === "string") throw new Error("Missing proxy port.");
  const response = await fetch(`http://127.0.0.1:${proxyAddress.port}`, { signal: AbortSignal.timeout(2000) });
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain(event.type);
  expect(socket).toBeDefined();
  socket!.resetAndDestroy();
  const result = await settlement;
  await reader.cancel().catch(() => undefined);
  if (status === "in_progress") {
    expect(result).toBeInstanceOf(UpstreamRequestError);
    expect(result).toMatchObject({ details: { streamSummary: { sawCompletedEvent: false } } });
  } else {
    expect(result).not.toBeInstanceOf(Error);
    if (result instanceof Error) throw result;
    expect(result.status).toBe(200);
    expect(classifyOpenAiUpstreamResult(result)).toBe(status === "completed" ? "success" : "upstream_stream_incomplete");
    expect(result.streamSummary?.sawCompletedEvent).toBe(status === "completed");
    expect(result.clientDisconnectPhase).toBe("none");
  }
});

it.each((["responses", "messages"] as const).flatMap(client => [false, true].map(reset => ({ client, reset }))))(
  "HTTP $client completion remains successful with TCP reset=$reset", async ({ client, reset }) => {
    let socket: Socket | undefined;
    const event = client === "responses"
      ? { type: "response.completed", response: { id: "resp_synthetic", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }
      : { type: "message_stop" };
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      socket = req.socket;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = client === "responses" ? [event] : [
        { type: "message_start", message: { id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic", content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
        event
      ];
      const payload = events.map(value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`).join("");
      if (reset) res.write(payload);
      else res.end(payload);
    });
    const app = await startApp(upstream.url, upstream.url, {
      claude: { primary: { base_url: upstream.url, upstream_protocol: "anthropic_messages" } }
    });
    const response = await postJson(app.url, client === "responses" ? "/v1/responses" : "/anthropic/v1/messages",
      client === "responses" ? { model: "synthetic", input: "Synthetic request", stream: true }
        : { model: "synthetic", max_tokens: 16, messages: [{ role: "user", content: "Synthetic request" }], stream: true });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain(event.type);
    if (reset) socket!.resetAndDestroy();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    await reader.cancel().catch(() => undefined);
    expect(log).toMatchObject({ status: 200, stream_outcome: "success", error_summary: null });
  }
);
