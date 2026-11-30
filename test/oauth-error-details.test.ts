import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { Readable, type Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRecord } from "../src/shared/records.js";
import { createCodexResponseTransform } from "../src/server/oauth-response.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());
const headers = { "content-type": "text/event-stream" };
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
async function collect(stream: Duplex, body: string): Promise<string> {
  Readable.from([Buffer.from(body)]).pipe(stream);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}
const errorDetails = { code: "rate_limit_exceeded", message: "Synthetic account quota is exhausted.", param: "model" };
const errorSource = (nested: boolean) => frame(nested
  ? { type: "error", error: { type: "rate_limit_error", ...errorDetails }, sequence_number: 0 }
  : { type: "error", ...errorDetails, sequence_number: 0 });
function deliveredError(body: string, stream: boolean, anthropic: boolean): Record<string, unknown> {
  const events: Record<string, unknown>[] = stream ? sseDataFrames(body).map(value => JSON.parse(value)) : [];
  const response: unknown = stream
    ? events.find(event => event.type === (anthropic ? "error" : "response.failed")) : JSON.parse(body);
  if (!isRecord(response)) throw new Error("Missing failure response.");
  const envelope = stream && !anthropic ? response.response : response;
  if (!isRecord(envelope) || !isRecord(envelope.error)) throw new Error("Missing error details.");
  return envelope.error;
}

describe("Codex standard error details", () => {
  for (const stream of [false, true]) for (const anthropic of [false, true]) {
    it.each([false, true])(`direct stream=${stream} anthropic=${anthropic} nested=%s retains the message`, async nested => {
      const adapter = createCodexResponseTransform(200, headers, stream, anthropic)!;
      const body = await collect(adapter.stream, errorSource(nested));
      expect(deliveredError(body, stream, anthropic).message).toBe(errorDetails.message);
      if (!anthropic) expect(deliveredError(body, stream, false)).toMatchObject(errorDetails);
      expect(adapter.sawTerminalEvent).toBe(true);
      expect(adapter.translationError).toBeTruthy();
    });
  }

  it.each([false, true])("preserves null fields and nested priority with stream=%s", async stream => {
    for (const details of [
      { code: null, message: "Synthetic unclassified failure.", param: null },
      { code: "unknown", param: null }
    ]) {
      const adapter = createCodexResponseTransform(200, headers, stream)!;
      const body = await collect(adapter.stream, frame({ type: "error", ...details }));
      expect(deliveredError(body, stream, false)).toEqual({ message: "Codex rejected the request.", ...details });
    }
    const adapter = createCodexResponseTransform(200, headers, stream)!;
    const nested = { type: "rate_limit_error", ...errorDetails };
    const body = await collect(adapter.stream, frame({ type: "error", message: "Outer message", error: nested }));
    expect(deliveredError(body, stream, false)).toEqual(nested);
  });

  for (const scope of ["codex", "claude"] as const) {
    const stream = scope === "claude";
    it.each([false, true])(`HTTP scope=${scope} nested=%s retains the message`, async nested => {
      const issuer = oauthTestProvider("openai-codex");
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(200, headers);
        res.end(errorSource(nested));
      });
      vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
        if (!(target instanceof URL)) throw new Error("Unexpected synthetic OAuth HTTP signature.");
        return http.request(new URL(target.pathname + target.search, upstream.url), {
          ...options, agent: undefined, headers: { ...options.headers, host: target.host }
        }, callback);
      }) as typeof https.request);
      const app = await startApp(undefined, undefined, { primary_failover: { auto_schedule: false } }, issuer);
      const accountId = await issuer.authorize(app.config.oauth);
      await app.config.saveOAuthProfile(scope, accountId, "Synthetic error details", "synthetic", app.config.revision);
      await app.config.applyProfile(scope, app.config.toPublicConfig().profile_scopes[scope].profiles[0].id);
      const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages",
        scope === "codex" ? { model: "synthetic", input: "hello", stream }
          : { model: "synthetic", max_tokens: 20, stream, messages: [{ role: "user", content: "hello" }] });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(deliveredError(body, stream, scope === "claude").message).toBe(errorDetails.message);
    });
  }
});
