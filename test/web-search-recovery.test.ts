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

  it.each(["before_search", "after_search"])("recovers rejected encrypted state %s without repeating MCP execution", async stage => {
    const mcp = await searchProvider();
    const requests: Json[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      requests.push(body);
      if (hasNative(body)) { writeJsonResponse(res, unsupported, 400); return; }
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
    const app = await startApp(upstream.url, undefined, { web_search_fallback: mcp.config });
    const response = await postJson(app.url, "/v1/responses", { ...request("codex"), input: [
      ...(stage === "before_search" ? [sealed] : []), { role: "user", content: "Search for current evidence." }
    ] });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_RECOVERED");
    expect.soft(response.headers.get("x-compactgate-context-fidelity")).toBe("degraded");
    expect(requests).toHaveLength(4);
    expect(requests.filter(hasNative)).toHaveLength(1);
    expect(mcp.calls).toHaveLength(1);
    const finalInput = requests.at(-1)!.input as Json[];
    expect(finalInput.some(item => item.encrypted_content)).toBe(false);
    expect(finalInput).toContainEqual(searchCall);
    expect(finalInput).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_search", output: expect.stringContaining("example.org/source") }));
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.web_search_recovery).toMatchObject({ outcome: "success", searches: 1 });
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
