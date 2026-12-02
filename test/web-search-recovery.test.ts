import http, { type IncomingMessage, type RequestOptions, type ServerResponse } from "node:http";
import https from "node:https";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyPrimaryRouteResult, PrimaryFailoverState } from "../src/server/primary-failover.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import {
  captureBody, captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse,
  type CapturedRequest
} from "./helpers/server-test-utils.js";

type Json = Record<string, unknown>;
type Scope = "codex" | "claude";
const searchTool = "compactgate_web_search";
const unsupported = { error: { type: "invalid_request_error", message: "unsupported server tool web_search on this upstream" } };
const sealed = { type: "reasoning", id: "rs_search", summary: [], encrypted_content: "synthetic-rejected-state" };
const searchCall = { id: "fc_search", type: "function_call", status: "completed", call_id: "call_search",
  name: searchTool, arguments: JSON.stringify({ query: "synthetic current evidence" }) };

afterEach(() => vi.restoreAllMocks());

async function searchProvider() {
  const calls: Json[] = [];
  const upstream = await startUpstream(async (req, res) => {
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    const message = JSON.parse(await captureBody(req)) as Json;
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const params = message.params as Json;
    let result: unknown;
    if (message.method === "initialize") {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "synthetic-search", version: "1" } };
    } else if (message.method === "tools/list") {
      result = { tools: [{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] };
    } else if (message.method === "tools/call") {
      calls.push(params);
      result = { content: [{ type: "text", text: JSON.stringify({ results: [
        { title: "Synthetic evidence", url: "https://example.org/source", content: "The answer is 42." }
      ] }) }] };
    } else { res.writeHead(400).end(); return; }
    writeJsonResponse(res, { jsonrpc: "2.0", id: message.id, result });
  });
  return { calls, config: {
    mysearch: { url: upstream.url, authorization_env: "", tool_name: "search" },
    tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
  } };
}

function request(scope: Scope): Json {
  return scope === "codex"
    ? { model: "test-model", stream: false, store: false, input: "Search for current evidence.", tools: [{ type: "web_search" }] }
    : { model: "test-model", stream: false, max_tokens: 256, messages: [{ role: "user", content: "Search for current evidence." }],
        tools: [{ type: "web_search_20250305", name: "web_search" }] };
}

function hasNative(body: Json): boolean {
  return (body.tools as Json[] | undefined)?.some(tool => String(tool.type).startsWith("web_search")) ?? false;
}

function responsesResult(output: Json[]): Json {
  return { id: "resp_search", object: "response", status: "completed", model: "test-model", output,
    usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } };
}

function answer(): Json {
  return { id: "msg_search", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "SEARCH_RECOVERED: 42 https://example.org/source", annotations: [] }] };
}

function sendCodex(res: ServerResponse, output: Json[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ type: "response.done", response: responsesResult(output) })}\n\n`);
}

async function oauthFixture(provider: "openai-codex" | "github-copilot", scope: Scope,
  respond: (request: CapturedRequest, res: ServerResponse) => void) {
  const mcp = await searchProvider();
  const issuer = oauthTestProvider(provider);
  const requests: CapturedRequest[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const captured = await captureRequest(req);
    requests.push(captured);
    respond(captured, res);
  });
  // Redirect only external TLS I/O; OAuth preparation and both gateway ingress paths stay real.
  vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
    if (!(target instanceof URL)) throw new Error("Unexpected synthetic OAuth request signature.");
    return http.request(new URL(target.pathname + target.search, upstream.url), {
      ...options, agent: undefined, headers: { ...options.headers, host: target.host }
    }, callback);
  }) as typeof https.request);
  const app = await startApp(undefined, undefined, { web_search_fallback: mcp.config, primary_failover: { auto_schedule: false } }, issuer);
  const accountId = await issuer.authorize(app.config.oauth);
  await app.config.saveOAuthProfile(scope, accountId, "Synthetic search OAuth", "test-model", app.config.revision);
  await app.config.applyProfile(scope, app.config.toPublicConfig().profile_scopes[scope].profiles[0].id);
  return { ...app, requests, mcp };
}

describe("search fallback preserves provider transport and recovery", () => {
  it.each(["legacy", "exhausted"])("never repeats a completed search during outer state recovery: %s", async mode => {
    const mcp = await searchProvider();
    const continuationSeals: number[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      if (!body.tools) { writeJsonResponse(res, responsesResult([answer()])); return; }
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
      const input = body.input as Json[];
      if (!input.some(item => item.type === "function_call_output")) {
        writeJsonResponse(res, responsesResult([searchCall]));
        return;
      }
      const index = input.findIndex(item => item.encrypted_content);
      continuationSeals.push(input.filter(item => item.encrypted_content).length);
      if (index === -1) writeJsonResponse(res, responsesResult([answer()]));
      else if (mode === "legacy") writeJsonResponse(res, { error: { code: "upstream_error", message: "foreign state" } }, 502);
      else writeJsonResponse(res, { error: { code: "invalid_encrypted_content", param: `input[${index}].encrypted_content`,
        message: "The encrypted content could not be verified." } }, 400);
    });
    const app = await startApp(upstream.url, undefined, { web_search_fallback: mcp.config, primary_failover: { auto_schedule: false } });
    const headers = { "x-compactgate-session": "synthetic-search-retry" };
    const history = Array.from({ length: mode === "legacy" ? 1 : 4 }, (_, i) => ({ ...sealed, id: `rs_${i}`, encrypted_content: `fixture_${i}` }));
    const send = () => postJson(app.url, "/v1/responses", { ...request("codex"), tools: [{ type: "web_search", max_uses: 1 }],
      input: [...history, { role: "user", content: "Search." }] }, headers);
    if (mode === "legacy") {
      const warm = await postJson(app.url, "/v1/responses", { model: "test-model", input: "Warm." }, { "x-compactgate-session": "warm" });
      expect(warm.status, await warm.text()).toBe(200);
      const first = await send();
      expect(first.status, await first.text()).toBe(502);
      expect(mcp.calls).toHaveLength(1);
      continuationSeals.length = 0;
    }
    const before = mcp.calls.length;
    const response = await send();
    const text = await response.text();
    expect(mcp.calls.length - before).toBe(1);
    expect(continuationSeals).toEqual(mode === "legacy" ? [1, 0] : [4, 3, 2, 1]);
    expect(response.status, text).toBe(mode === "legacy" ? 200 : 400);
    expect(text).toContain(mode === "legacy" ? "SEARCH_RECOVERED" : "invalid_encrypted_content");
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.web_search_recovery).toMatchObject({ searches: 1, model_rounds: 1 + continuationSeals.length,
      outcome: mode === "legacy" ? "success" : "failed" });
  });

  it.each((["codex", "claude"] as const).flatMap(scope => [
    "success", "sse_failure", "http_failure", "incomplete", "reset", "missing_usage", "missing_output", "recovered", "recovered_http", "recovered_missing_usage"
  ].map(scenario => ({ scope, scenario }))))("accounts for each internal model attempt through $scope: $scenario", async ({ scope, scenario }) => {
    const mcp = await searchProvider();
    const recovers = scenario.startsWith("recovered");
    let rounds = 0;
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
      if (++rounds === 1) {
        writeJsonResponse(res, responsesResult(recovers ? [sealed, searchCall] : [searchCall]));
        return;
      }
      if (recovers && !(body.input as Json[]).some(item => item.encrypted_content)) {
        writeJsonResponse(res, responsesResult([answer()]));
        return;
      }
      const usage = scenario === "missing_usage" || scenario === "recovered_missing_usage" ? undefined
        : { input_tokens: 11, ...(scenario === "missing_output" ? {} : { output_tokens: 3 }), total_tokens: 14 };
      const error = { type: "invalid_request_error", code: recovers ? "invalid_encrypted_content" : "server_error",
        message: recovers ? "The encrypted content could not be verified." : "Synthetic generation failure." };
      if (scenario === "success") {
        writeJsonResponse(res, { ...responsesResult([answer()]), usage });
      } else if (scenario === "http_failure" || scenario === "recovered_http") {
        writeJsonResponse(res, { error, usage }, recovers ? 400 : 500);
      } else if (scenario === "reset") {
        const frame = `data: ${JSON.stringify({ type: "response.created", response: { status: "in_progress", output: [], usage } })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream", "content-length": Buffer.byteLength(frame) + 1, connection: "close" });
        res.end(frame);
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (scenario === "recovered") res.write(`data: ${JSON.stringify({ type: "response.created", response: {
          status: "in_progress", output: [], usage: { input_tokens: 11, output_tokens: 0 }
        } })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: scenario === "incomplete" ? "response.created" : "response.failed", response: {
          id: "resp_usage", status: scenario === "incomplete" ? "in_progress" : "failed", output: [],
          usage: scenario === "recovered" ? { ...usage, input_tokens: 0 } : usage,
          ...(scenario === "incomplete" ? {} : { error })
        } })}\n\n`);
      }
    });
    const route = { base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: "" };
    const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route },
      primary_failover: { auto_schedule: false }, web_search_fallback: mcp.config });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", request(scope));
    const text = await response.text();
    const success = scenario === "success" || recovers;
    expect(text.includes("SEARCH_RECOVERED"), text).toBe(success);
    if (success) {
      const reported = JSON.parse(text).usage ?? {};
      if (scenario === "recovered_missing_usage") {
        for (const field of ["input_tokens", "output_tokens", "total_tokens"]) expect(reported).not.toHaveProperty(field);
      } else {
        expect(reported).toMatchObject({ input_tokens: recovers ? 25 : 18, output_tokens: recovers ? 7 : 5,
          ...(scope === "codex" ? { total_tokens: recovers ? 32 : 23 } : {}) });
      }
    }
    const log = await waitForLogEntry(app.url, entry => entry.route === (scope === "codex" ? "primary" : "claude"));
    expect(rounds).toBe(recovers ? 3 : 2);
    expect(mcp.calls).toHaveLength(1);
    expect(log.web_search_recovery).toMatchObject({ outcome: success ? "success" : "failed", model_rounds: rounds, searches: 1 });
    expect(log.error_summary === null).toBe(success);
    expect(log).toMatchObject(scenario === "missing_usage" || scenario === "recovered_missing_usage"
      ? { input_tokens: null, output_tokens: null, total_tokens: null }
      : { input_tokens: recovers ? 25 : 18, output_tokens: scenario === "missing_output" ? null : recovers ? 7 : 5,
          total_tokens: recovers ? 32 : 23 });
  });

  it.each([false, true].flatMap(stream => [false, true].map(stateful => ({ stream, stateful }))))(
    "normalizes the native rejection when MCP fails (stream=$stream, stateful=$stateful)", async ({ stream, stateful }) => {
    const app = await oauthFixture("openai-codex", "codex", (captured, res) => {
      const body = JSON.parse(captured.body) as Json;
      if (hasNative(body)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ type: "response.done", response: { status: "failed", output: [], error: unsupported.error } })}\n\n`);
      } else sendCodex(res, [searchCall]);
    });
    await app.config.patch({ web_search_fallback: {
      mysearch: { ...app.mcp.config.mysearch, tool_name: "unavailable_search" }, tavily: app.mcp.config.tavily
    } });
    const response = await postJson(app.url, "/v1/responses", { ...request("codex"), stream,
      ...(stateful ? { previous_response_id: "resp_parent" } : {}) });
    const text = await response.text();
    expect(response.headers.get("content-type")).toContain(stream ? "text/event-stream" : "application/json");
    expect(text).toContain("unsupported server tool");
    expect(text).not.toContain('"type":"response.done"');
    if (stream) expect(text).toContain("event: response.failed");
    else expect(JSON.parse(text)).toMatchObject({ status: "failed", error: unsupported.error });
    expect(app.requests).toHaveLength(2);
    expect(app.mcp.calls).toHaveLength(0);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.web_search_recovery).toMatchObject({ outcome: "failed", searches: 0 });
    expect(log.error_summary).toContain("MCP search failed");
  });

  it.each(([{ scope: "codex", stateful: false }, { scope: "codex", stateful: true },
    { scope: "claude", stateful: false }] as const).flatMap(item => [false, true].map(stream => ({ ...item, stream }))))(
    "keeps the client error after search state recovery exhausts ($scope, stream=$stream, stateful=$stateful)", async ({ scope, stream, stateful }) => {
    const error = { type: "invalid_request_error", code: "invalid_encrypted_content", message: "The encrypted content could not be verified." };
    const app = await oauthFixture("openai-codex", scope, (captured, res) => {
      const body = JSON.parse(captured.body) as Json;
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
      if ((body.input as Json[]).some(item => item.type === "function_call_output")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ type: "response.done", response: { status: "failed", output: [], error } })}\n\n`);
      } else sendCodex(res, [sealed, searchCall]);
    });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", {
      ...request(scope), stream, ...(stateful ? { previous_response_id: "resp_parent" } : {})
    });
    const text = await response.text();
    expect(response.headers.get("content-type")).toContain(stream ? "text/event-stream" : "application/json");
    expect(text).toContain(error.message);
    expect(text).not.toContain('"type":"response.done"');
    if (stream) expect(text).toContain(scope === "codex" ? "event: response.failed" : "event: error");
    else expect(JSON.parse(text)).toMatchObject(scope === "codex" ? { status: "failed", error } : { type: "error", error: { message: error.message } });
    expect(app.requests).toHaveLength(scope === "codex" ? 4 : 3);
    expect(app.mcp.calls).toHaveLength(1);
  });

  it.each([false, true].flatMap(stream => ["http", "sse"].map(failure => ({ stream, failure }))))(
    "recovers Claude search continuation state over $failure (stream=$stream)", async ({ stream, failure }) => {
    const app = await oauthFixture("openai-codex", "claude", (captured, res) => {
      const body = JSON.parse(captured.body) as Json;
      const input = body.input as Json[];
      if (input.some(item => item.encrypted_content)) {
        const error = { type: "invalid_request_error", code: "invalid_encrypted_content",
          message: "The encrypted content could not be verified. Encrypted content could not be decrypted or parsed." };
        if (failure === "http") writeJsonResponse(res, { error }, 400);
        else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ type: "response.done", response: { status: "failed", output: [], error } })}\n\n`);
        }
      } else sendCodex(res, input.some(item => item.type === "function_call_output") ? [answer()] : [sealed, searchCall]);
    });
    const response = await postJson(app.url, "/anthropic/v1/messages", { ...request("claude"), stream });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_RECOVERED");
    expect(response.headers.get("content-type")).toContain(stream ? "text/event-stream" : "application/json");
    expect(response.headers.get("x-compactgate-context-fidelity")).toBe("degraded");
    expect(app.mcp.calls).toHaveLength(1);
    expect(app.requests).toHaveLength(3);
    const before = JSON.parse(app.requests[1].body).input as Json[];
    const after = JSON.parse(app.requests[2].body).input as Json[];
    expect(before).toContainEqual(sealed);
    expect(after.some(item => item.encrypted_content)).toBe(false);
    expect(after).toContainEqual(searchCall);
    expect(after).toContainEqual(before.find(item => item.type === "function_call_output"));
    expect(new Set(app.requests.map(item => item.headers.authorization)).size).toBe(1);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.web_search_recovery).toMatchObject({ outcome: "success", searches: 1, model_rounds: 3 });
    expect(log.error_summary).toBeNull();
  });

  it.each(["disabled", "authentication"])("keeps Claude search recovery bounded for %s", async scenario => {
    const app = await oauthFixture("openai-codex", "claude", (captured, res) => {
      const input = JSON.parse(captured.body).input as Json[];
      if (input.some(item => item.type === "function_call_output")) writeJsonResponse(res, { error: {
        type: "invalid_request_error", code: scenario === "disabled" ? "invalid_encrypted_content" : "invalid_api_key",
        message: scenario === "disabled" ? "The encrypted content could not be verified." : "Authentication failed."
      } }, scenario === "disabled" ? 400 : 401);
      else sendCodex(res, [sealed, searchCall]);
    });
    if (scenario === "disabled") await app.config.patch({ primary_failover: { state_portability: "off" } });
    const response = await postJson(app.url, "/anthropic/v1/messages", request("claude"));
    expect(response.status).toBe(scenario === "disabled" ? 400 : 401);
    expect(await response.text()).toContain(scenario === "disabled" ? "encrypted content" : "Authentication failed");
    expect(app.requests).toHaveLength(2);
    expect(app.mcp.calls).toHaveLength(1);
    expect(response.headers.get("x-compactgate-context-fidelity")).toBeNull();
  });

  it.each([false, true])("keeps the Claude error format for failed Codex OAuth search (stream=%s)", async stream => {
    const message = "synthetic model unavailable";
    const app = await oauthFixture("openai-codex", "claude", (_captured, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ type: "response.done", response: { status: "failed", output: [],
        error: { type: "server_error", message } } })}\n\n`);
    });
    const controlBody: Json = { ...request("claude"), stream };
    delete controlBody.tools;
    const control = await postJson(app.url, "/anthropic/v1/messages", controlBody);
    const expected = await control.text();
    expect(expected).toContain(message);
    const response = await postJson(app.url, "/anthropic/v1/messages", { ...request("claude"), stream });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(control.headers.get("content-type"));
    expect(await response.text()).toBe(expected);
    expect(app.requests).toHaveLength(2);
    expect(app.mcp.calls).toEqual([]);
  });

  it.each(["codex", "claude"] as const)("keeps Codex OAuth stream=true in every MCP model round through %s", async scope => {
    const app = await oauthFixture("openai-codex", scope, (captured, res) => {
      const body = JSON.parse(captured.body) as Json;
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
      if (body.stream !== true) { writeJsonResponse(res, { error: { message: "Codex requires stream=true" } }, 400); return; }
      sendCodex(res, (body.input as Json[]).some(item => item.type === "function_call_output") ? [answer()] : [searchCall]);
    });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", request(scope));
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_RECOVERED");
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(app.requests).toHaveLength(scope === "codex" ? 3 : 2);
    expect(app.requests.every(captured => JSON.parse(captured.body).stream === true)).toBe(true);
    expect(app.requests.every(captured => captured.headers.accept === "text/event-stream")).toBe(true);
    expect(app.mcp.calls).toHaveLength(1);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.web_search_recovery).toMatchObject({ outcome: "success", searches: 1, model_rounds: 2 });
    expect(log.error_summary).toBeNull();
  });

  it.each(["codex", "claude"] as const)("recomputes Copilot x-initiator after the MCP tool result through %s", async scope => {
    const app = await oauthFixture("github-copilot", scope, (captured, res) => {
      const body = JSON.parse(captured.body) as Json;
      const finished = (body.messages as Json[]).some(message => message.role === "tool");
      if (finished && captured.headers["x-initiator"] !== "agent") {
        writeJsonResponse(res, { error: { message: "Synthetic Copilot requires agent initiator for a tool continuation" } }, 400);
        return;
      }
      writeJsonResponse(res, { id: "chat_search", object: "chat.completion", model: "test-model", choices: [{ index: 0,
        message: { role: "assistant", content: finished ? "SEARCH_RECOVERED: 42 https://example.org/source" : null,
          ...(!finished ? { tool_calls: [{ id: "call_search", type: "function", function: {
            name: searchTool, arguments: searchCall.arguments
          } }] } : {}) }, finish_reason: finished ? "stop" : "tool_calls" }],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } });
    });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", request(scope));
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_RECOVERED");
    expect(app.requests.map(captured => captured.headers["x-initiator"])).toEqual(["user", "agent"]);
    expect(app.mcp.calls).toHaveLength(1);
  });

  it.each(["before_search", "after_search", "none"].flatMap(stage => [false, true].map(stream => ({ stage, stream }))))(
    "preserves checkpoint fidelity after recovery $stage (stream=$stream) without repeating MCP", async ({ stage, stream }) => {
    const mcp = await searchProvider();
    const requests: Json[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      requests.push(body);
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
      if (body.previous_response_id) {
        writeJsonResponse(res, { error: { code: "previous_response_not_found" } }, 400);
        return;
      }
      const input = body.input as Json[];
      if (input.some(item => item.encrypted_content)) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", code: "invalid_encrypted_content",
          message: "The encrypted content could not be verified. Encrypted content could not be decrypted or parsed." } }, 400);
      } else if (input.some(item => item.type === "function_call_output")) {
        writeJsonResponse(res, responsesResult([answer()]));
      } else {
        writeJsonResponse(res, responsesResult(stage === "after_search" ? [sealed, searchCall] : [searchCall]));
      }
    });
    const app = await startApp(upstream.url, undefined, { web_search_fallback: mcp.config,
      primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 } });
    const headers = { "x-compactgate-session": "synthetic-search-checkpoint" };
    const response = await postJson(app.url, "/v1/responses", { ...request("codex"), stream, input: [
      ...(stage === "before_search" ? [sealed] : []), { role: "user", content: "Search for current evidence." }
    ] }, headers);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_RECOVERED");
    expect(response.headers.get("x-compactgate-context-fidelity")).toBe(stage === "none" ? null : "degraded");
    expect(requests).toHaveLength(stage === "none" ? 3 : 4);
    expect(requests.filter(hasNative)).toHaveLength(1);
    expect(mcp.calls).toHaveLength(1);
    const finalInput = requests.at(-1)!.input as Json[];
    expect(finalInput.some(item => item.encrypted_content)).toBe(false);
    expect(finalInput).toContainEqual(searchCall);
    expect(finalInput).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_search", output: expect.stringContaining("example.org/source") }));
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.web_search_recovery).toMatchObject({ outcome: "success", searches: 1 });
    expect(log.error_summary).toBeNull();
    const follow = await postJson(app.url, "/v1/responses", { model: "test-model", store: false, stream,
      previous_response_id: "resp_search", input: [{ role: "user", content: "Continue." }] }, headers);
    expect(follow.status, await follow.text()).toBe(200);
    expect(follow.headers.get("x-compactgate-context-fidelity")).toBe(stage === "none" ? "exact" : "degraded");
    expect(requests).toHaveLength(stage === "none" ? 5 : 6);
    expect(mcp.calls).toHaveLength(1);
    const restoredInput = requests.at(-1)!.input as Json[];
    expect(restoredInput).toContainEqual(expect.objectContaining({ type: searchCall.type, call_id: searchCall.call_id,
      name: searchCall.name, arguments: searchCall.arguments }));
    expect(restoredInput).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_search",
      output: expect.stringContaining("example.org/source") }));
  });

  it.each(["before_search", "after_search"].flatMap(stage => [false, true].map(stream => ({ stage, stream }))))(
    "recovers early Codex OAuth SSE state errors $stage (stream=$stream)", async ({ stage, stream }) => {
    const app = await oauthFixture("openai-codex", "codex", (captured, res) => {
      const body = JSON.parse(captured.body) as Json;
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
      const input = body.input as Json[];
      if (input.some(item => item.encrypted_content)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ type: "response.done", response: { status: "failed", output: [],
          error: { code: "invalid_encrypted_content", message: "The encrypted content could not be verified." }
        } })}\n\n`);
      } else sendCodex(res, input.some(item => item.type === "function_call_output") ? [answer()]
        : stage === "after_search" ? [sealed, searchCall] : [searchCall]);
    });
    const response = await postJson(app.url, "/v1/responses", { ...request("codex"), stream, input: [
      ...(stage === "before_search" ? [sealed] : []), { role: "user", content: "Search for current evidence." }
    ] });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_RECOVERED");
    expect(text).not.toContain("invalid_encrypted_content");
    expect(response.headers.get("x-compactgate-context-fidelity")).toBe("degraded");
    expect(app.requests).toHaveLength(4);
    expect(app.mcp.calls).toHaveLength(1);
    const finalInput = JSON.parse(app.requests.at(-1)!.body).input as Json[];
    expect(finalInput.some(item => item.encrypted_content)).toBe(false);
    expect(finalInput).toContainEqual(searchCall);
    expect(finalInput).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_search",
      output: expect.stringContaining("example.org/source") }));
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.web_search_recovery).toMatchObject({ outcome: "success", searches: 1, model_rounds: 3 });
    expect(log.error_summary).toBeNull();
  });

  it("does not report an earlier model round as healthy when the post-search model connection fails", async () => {
    const mcp = await searchProvider();
    const recorded = vi.spyOn(PrimaryFailoverState.prototype, "recordResult");
    let disconnected = false;
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
      if ((body.input as Json[]).some(item => item.type === "function_call_output")) {
        disconnected = true;
        res.destroy();
      } else writeJsonResponse(res, responsesResult([searchCall]));
    });
    const app = await startApp(upstream.url, undefined, { web_search_fallback: mcp.config });
    const response = await postJson(app.url, "/v1/responses", { ...request("codex"), input: [{ role: "user", content: "Search for current evidence." }] });
    const text = await response.text();
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(text).not.toContain("SEARCH_RECOVERED");
    const requestId = response.headers.get("x-compactgate-request-id") ?? (JSON.parse(text) as Json).request_id;
    expect(requestId, text).toBeTypeOf("string");
    const log = await waitForLogEntry(app.url, entry => entry.request_id === requestId);
    expect(disconnected).toBe(true);
    expect(mcp.calls).toHaveLength(1);
    expect(log.web_search_recovery).toMatchObject({ outcome: "failed", searches: 1 });
    expect(log).toMatchObject({ input_tokens: null, output_tokens: null, total_tokens: null });
    expect(log.error_summary).toBeTruthy();
    expect(recorded).toHaveBeenCalledTimes(1);
    const [selection, result] = recorded.mock.calls[0];
    expect(result).not.toBeNull();
    expect(typeof result).toBe("object");
    if (typeof result === "object" && result !== null) {
      expect(classifyPrimaryRouteResult(result, selection.context)).toBe("transient");
    }
  });
});
