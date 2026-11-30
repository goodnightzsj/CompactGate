import { setTimeout as delay } from "node:timers/promises";
import http from "node:http";
import { gzipSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createOpenAiStreamObserver, createAnthropicStreamObserver } from "../src/server/upstream-openai-stream.js";
import { classifyOpenAiUpstreamResult, summarizeOpenAiStreamFailure, classifyAnthropicUpstreamResult, summarizeAnthropicStreamFailure } from "../src/server/upstream-client.js";
import { captureBody, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const text = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Synthetic answer"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_synthetic","status":"completed","output":[],"usage":{"output_tokens":3}}}\n\n';
const headers = { "content-type": "text/event-stream", "content-encoding": "gzip" };

describe("compressed terminal failures", () => {
  it.each([false, true].flatMap(corrupt => ["openai", "anthropic"].map(protocol => ({ corrupt, protocol }))))("classifier preserves decompression outcome $protocol, corrupt=$corrupt", async ({ corrupt, protocol }) => {
    const anthropic = protocol === "anthropic";
    const encoded = gzipSync(anthropic ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n' : text);
    const observer = (anthropic ? createAnthropicStreamObserver : createOpenAiStreamObserver)(headers)!;
    observer.observe(encoded.subarray(0, -8));
    await delay(10);
    const trailer = Buffer.from(encoded.subarray(-8));
    if (corrupt) trailer[0] ^= 0xff;
    observer.observe(trailer);
    const streamSummary = await observer.finish();
    expect(streamSummary.sawCompletedEvent).toBe(true);
    expect(streamSummary.decodeError).toBe(corrupt);
    const result = { status: 200, errorSummary: null, responseBody: encoded, responseBodyTruncated: false,
      responseHeaders: headers, firstTokenMs: 1, clientDisconnectPhase: "none" as const, streamSummary };
    expect.soft((anthropic ? classifyAnthropicUpstreamResult : classifyOpenAiUpstreamResult)(result)).toBe(corrupt ? "upstream_stream_incomplete" : "success");
    expect.soft((anthropic ? summarizeAnthropicStreamFailure : summarizeOpenAiStreamFailure)(result) !== null).toBe(corrupt);
  });

  it.each([false, true])("real native Responses proxy logs delivery outcome, corrupt=%s", async corrupt => {
    const encoded = gzipSync(text);
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, headers);
      res.write(encoded.subarray(0, -8));
      await delay(30);
      const trailer = Buffer.from(encoded.subarray(-8));
      if (corrupt) trailer[0] ^= 0xff;
      res.end(trailer);
    });
    const app = await startApp(upstream.url);
    const response = await new Promise<{ requestId: string | undefined; body: Buffer }>((resolve, reject) => {
      const req = http.request(`${app.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" } }, res => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("end", () => resolve({ requestId: res.headers["x-compactgate-request-id"] as string | undefined, body: Buffer.concat(chunks) }));
        res.once("error", reject);
      });
      req.setTimeout(1500, () => req.destroy(new Error("Synthetic client delivery timed out")));
      req.once("error", reject);
      req.end(JSON.stringify({ model: "synthetic", input: "synthetic", stream: true }));
    });
    if (corrupt) expect(() => gunzipSync(response.body)).toThrow();
    else expect(gunzipSync(response.body).toString()).toBe(text);
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.requestId);
    expect.soft(entry.stream_outcome).toBe(corrupt ? "upstream_stream_incomplete" : "success");
    expect.soft(entry.error_summary !== null).toBe(corrupt);
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(result => result.json());
    expect.soft(stats.summary.error_requests).toBe(corrupt ? 1 : 0);
  });
});
