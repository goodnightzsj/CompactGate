import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";

afterEach(() => vi.restoreAllMocks());

const routes = [
  { source: "responses", client: "native" },
  { source: "responses", client: "anthropic" },
  { source: "chat", client: "native" },
  { source: "chat", client: "responses" },
  { source: "chat", client: "anthropic" }
];

describe("converted usage retains source knowledge", () => {
  it.each([false, true].flatMap(stream => [
    { stream, usage: { total_tokens: 91 }, fresh: null, output: null },
    { stream, usage: { input_tokens: 5, total_tokens: 91 }, fresh: 5, output: null },
    { stream, usage: { input_tokens: 5, output_tokens: 3, total_tokens: 91, input_tokens_details: { cached_tokens: 2 } }, fresh: 3, output: 3 }
  ]))("retains a reported total and only observed components through Messages: $usage stream=$stream", async ({ stream, usage, fresh, output }) => {
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      const source = { id: "resp_synthetic", model: "synthetic", status: "completed", output: [], usage };
      res.end(stream ? "data: " + JSON.stringify({ type: "response.completed", response: source }) + "\n\n" : JSON.stringify(source));
    });
    const app = await startApp(upstream.url, undefined, {
      claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: "" } }
    });
    const response = await postJson(app.url, "/anthropic/v1/messages", {
      model: "synthetic", stream, max_tokens: 50, messages: [{ role: "user", content: "hi" }]
    });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('"total_tokens"');
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(entry).toMatchObject({ input_tokens: fresh, output_tokens: output, total_tokens: 91, stream_outcome: "success" });
    const stats = await fetch(app.url + "/api/logs/stats?view=usage").then(result => result.json());
    expect(stats.summary).toMatchObject({ total_tokens: 91, usage_observed_requests: 1 });
  });
  it.each(["codex", "claude"].flatMap(scope => [false, true].map(stream => ({ scope, stream }))))
    ("retains Codex failed usage through $scope stream=$stream", async ({ scope, stream }) => {
    const issuer = oauthTestProvider("openai-codex");
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ type: "response.done", response: { id: "resp_synthetic", status: "failed", model: "synthetic", output: [],
        error: { type: "server_error", message: "Synthetic OAuth failure" },
        usage: { input_tokens: 5, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } } } })}\n\n`);
    });
    vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
      if (!(target instanceof URL)) throw new Error("Unexpected synthetic OAuth HTTP signature.");
      return http.request(new URL(target.pathname + target.search, upstream.url), {
        ...options, agent: undefined, headers: { ...options.headers, host: target.host }
      }, callback);
    }) as typeof https.request);
    const app = await startApp(undefined, undefined, { primary_failover: { auto_schedule: false } }, issuer);
    const account = await issuer.authorize(app.config.oauth);
    const profileScope = scope === "codex" ? "codex" : "claude";
    await app.config.saveOAuthProfile(profileScope, account, "Synthetic OAuth", "synthetic", app.config.revision);
    await app.config.applyProfile(profileScope, app.config.toPublicConfig().profile_scopes[profileScope].profiles[0].id);
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages",
      scope === "codex" ? { model: "synthetic", input: "hello", stream }
        : { model: "synthetic", max_tokens: 30, messages: [{ role: "user", content: "hello" }], stream });
    expect(await response.text()).toContain("Synthetic OAuth failure");
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.stream_outcome).not.toBe("success");
    expect(log).toMatchObject({ input_tokens: 5, output_tokens: 3, cached_input_tokens: 2, total_tokens: 8 });
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
    expect(stats.summary).toMatchObject({ usage_observed_requests: 1, input_tokens: 5, output_tokens: 3, total_tokens: 8 });
  });

  it.each(routes.flatMap(route => [false, true].flatMap(stream =>
    ["missing", "empty", "zero", "known"].flatMap(kind => (route.source === "responses" ? [false, true] : [false])
      .map(failed => ({ ...route, stream, kind, failed })))
  )))("source=$source client=$client stream=$stream usage=$kind failed=$failed", async ({ source, client, stream, kind, failed }) => {
    const known = kind === "known";
    const usage = kind === "missing" ? undefined : kind === "empty" ? {} : source === "chat"
      ? { prompt_tokens: known ? 5 : 0, completion_tokens: known ? 3 : 0, total_tokens: known ? 8 : 0,
          ...(known ? { prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } } : {}) }
      : { input_tokens: known ? 5 : 0, output_tokens: known ? 3 : 0, total_tokens: known ? 8 : 0,
          ...(known ? { input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 1 } } : {}) };
    const text = "Synthetic full answer";
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      if (source === "responses") {
        const response = { id: "resp_synthetic", model: "synthetic", status: failed ? "failed" : "completed",
          ...(failed ? { error: { type: "server_error", message: "Synthetic late failure" } } : {}),
          output: [{ type: "message", id: "msg_synthetic", role: "assistant", status: "completed",
            content: [{ type: "output_text", text }] }], usage };
        res.end(stream
          ? `data: ${JSON.stringify({ type: failed ? "response.failed" : "response.completed", response })}\n\n`
          : JSON.stringify(response));
      } else if (stream) {
        res.end(`data: ${JSON.stringify({ id: "chat_synthetic", model: "synthetic",
          choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`);
      } else {
        res.end(JSON.stringify({ id: "chat_synthetic", model: "synthetic",
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }));
      }
    });
    const upstreamProtocol = source === "chat" ? "openai_chat" : "openai_responses";
    const app = await startApp(upstream.url, undefined, {
      primary: { upstream_protocol: upstreamProtocol },
      claude: { primary: { base_url: upstream.url, upstream_protocol: upstreamProtocol, api_key_env: "" } }
    });
    const path = client === "anthropic" ? "/anthropic/v1/messages"
      : source === "chat" && client === "native" ? "/v1/chat/completions" : "/v1/responses";
    const response = await postJson(app.url, path, { model: "synthetic", stream, max_tokens: 100,
      ...(path === "/v1/responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }) });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(failed ? "Synthetic late failure" : text);
    const observed = known || kind === "zero";
    if (source === "chat" && client === "responses" && !observed) {
      const envelope = stream
        ? sseDataFrames(body).map(frame => JSON.parse(frame))
          .find(event => event.type === "response.completed")?.response
        : JSON.parse(body);
      expect(envelope).toBeDefined();
      if (stream) expect(envelope.usage).toBeNull();
      else expect(envelope).not.toHaveProperty("usage");
    }
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
    expect(entry.stream_outcome === "success").toBe(!failed);
    expect(entry).toMatchObject({
      input_tokens: known ? client === "anthropic" && !failed ? 3 : 5 : observed ? 0 : null,
      output_tokens: known ? 3 : observed ? 0 : null,
      total_tokens: known ? 8 : observed ? 0 : null,
      cached_input_tokens: known ? 2 : null,
      reasoning_tokens: known ? 1 : null
    });
    expect(stats.summary.usage_observed_requests).toBe(observed ? 1 : 0);
    if (known) expect(stats.summary).toMatchObject({ input_tokens: 5, output_tokens: 3, total_tokens: 8 });
  });
});
