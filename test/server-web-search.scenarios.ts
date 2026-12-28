import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { PublicConfig, UpstreamProtocol, WebSearchFallbackConfig } from "../src/shared/types.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import {
  captureBody, captureRequest, fetchJson, postJson, startApp, startAppInDir, startUpstream, waitForLogEntry, writeJsonResponse
} from "./helpers/server-test-utils.js";

type ClientProtocol = "openai_responses" | "anthropic_messages";
type Json = Record<string, unknown>;
const clients: ClientProtocol[] = ["openai_responses", "anthropic_messages"];
const internalTool = "compactgate_web_search";
const unsupported = { error: { type: "invalid_request_error", code: "invalid_request_unclassified",
  message: 'unsupported for this wire format: server tool "web_search" (type "web_search_20250305") cannot run on this upstream' } };
const searchResult = { content: [{ type: "text", text: JSON.stringify({ results: [
  { title: "Synthetic source", url: "https://example.org/search-evidence", content: "The answer is 42." }
] }) }] };
const toolFailure = { isError: true, content: [{ type: "text", text: "synthetic search service failure" }] };

async function startMcp(provider: "mysearch" | "tavily", result: unknown = searchResult, order: string[] = []) {
  const calls: Json[] = [];
  const methods: string[] = [];
  const toolName = provider === "mysearch" ? "search" : "tavily_search";
  const upstream = await startUpstream(async (req, res) => {
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    const message = JSON.parse(await captureBody(req)) as Json;
    methods.push(String(message.method));
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const params = message.params as Json | undefined;
    let value: unknown;
    if (message.method === "initialize") {
      value = { protocolVersion: params?.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: `synthetic-${provider}`, version: "1.0" } };
    } else if (message.method === "tools/list") {
      value = { tools: [{ name: toolName, inputSchema: { type: "object", properties: { query: { type: "string" } },
        required: ["query"], additionalProperties: false } }] };
    } else if (message.method === "tools/call") {
      calls.push(params ?? {});
      order.push(provider);
      value = result;
    } else { res.writeHead(400).end(); return; }
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `synthetic-${provider}` });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: value }));
  });
  return { calls, methods, endpoint: { url: upstream.url, authorization_env: "", tool_name: toolName } };
}

function toolName(tool: Json): unknown {
  return tool.function && typeof tool.function === "object" ? (tool.function as Json).name : tool.name;
}

function hasNativeSearch(body: Json): boolean {
  return (body.tools as Json[] | undefined)?.some(tool => String(tool.type).startsWith("web_search")) ?? false;
}

function hasSearchResult(body: Json, protocol: UpstreamProtocol): boolean {
  if (protocol === "openai_responses") return (body.input as Json[]).some(item => item.type === "function_call_output");
  const messages = body.messages as Json[];
  return protocol === "openai_chat" ? messages.some(message => message.role === "tool")
    : messages.some(message => Array.isArray(message.content) && message.content.some((block: Json) => block.type === "tool_result"));
}

function modelResponse(protocol: UpstreamProtocol, model: unknown, text: string, callName?: string): Json {
  const args = callName === internalTool ? { query: "current synthetic evidence" } : { path: "README.md" };
  if (protocol === "anthropic_messages") return { id: "msg_synthetic_search", type: "message", role: "assistant", model,
    content: callName ? [{ type: "tool_use", id: "toolu_synthetic", name: callName, input: args }] : [{ type: "text", text }],
    stop_reason: callName ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 2, output_tokens: 3 } };
  if (protocol === "openai_chat") return { id: "chatcmpl_synthetic_search", object: "chat.completion", created: 1, model,
    choices: [{ index: 0, finish_reason: callName ? "tool_calls" : "stop", message: { role: "assistant", content: callName ? null : text,
      ...(callName ? { tool_calls: [{ id: "call_synthetic", type: "function", function: { name: callName, arguments: JSON.stringify(args) } }] } : {}) } }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } };
  return { id: "resp_synthetic_search", object: "response", created_at: 1, status: "completed", model,
    output: callName ? [{ id: "fc_synthetic", type: "function_call", status: "completed", call_id: "call_synthetic", name: callName,
      arguments: JSON.stringify(args) }] : [{ id: "msg_synthetic", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } };
}

function event(type: string, body: Json): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
}

function metadata(protocol: ClientProtocol, model: unknown): string {
  return protocol === "openai_responses" ? event("response.created", {
    response: { id: "resp_synthetic_native", object: "response", status: "in_progress", model, output: [] }
  }) : event("message_start", { message: { id: "msg_synthetic_native", type: "message", role: "assistant", model,
    content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 0 } } });
}

function nativeSse(protocol: ClientProtocol, model: unknown): string {
  if (protocol === "openai_responses") return metadata(protocol, model) + event("response.completed", {
    response: modelResponse(protocol, model, "NATIVE_ANSWER")
  });
  return metadata(protocol, model) + event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "NATIVE_ANSWER" } })
    + event("content_block_stop", { index: 0 })
    + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })
    + event("message_stop", {});
}

interface ModelOptions {
  native?: "success" | "reject" | "early_stream_error" | "late_stream_error";
  error?: Json;
  nativeStatus?: number;
  streamError?: Json;
  finalTool?: boolean;
  transform?: (response: Json, request: Json, protocol: UpstreamProtocol) => Json;
}

async function startModel(options: ModelOptions = {}) {
  const requests: { body: Json; protocol: UpstreamProtocol }[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const captured = await captureRequest(req);
    const body = JSON.parse(captured.body) as Json;
    const protocol: UpstreamProtocol = captured.url.includes("/messages") ? "anthropic_messages"
      : captured.url.includes("/chat/completions") ? "openai_chat" : "openai_responses";
    requests.push({ body, protocol });
    if (hasNativeSearch(body)) {
      if (options.native === "success") {
        if (body.stream && protocol !== "openai_chat") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(nativeSse(protocol, body.model));
        } else writeJsonResponse(res, modelResponse(protocol, body.model, "NATIVE_ANSWER"));
      } else if (options.native === "early_stream_error" || options.native === "late_stream_error") {
        sendStreamError(res, protocol as ClientProtocol, body.model, options.native === "late_stream_error", options.streamError);
      } else writeJsonResponse(res, options.error ?? unsupported, options.nativeStatus ?? 400);
      return;
    }
    const choice = body.tool_choice as Json | undefined;
    if (choice?.type === "allowed_tools" && (choice.tools as Json[]).some(selected =>
      !(body.tools as Json[]).some(tool => tool.type === selected.type && tool.name === selected.name))) {
      writeJsonResponse(res, { error: { type: "invalid_request_error", message: "An allowed tool is missing from tools." } }, 400);
      return;
    }
    const response = modelResponse(protocol, body.model, "MCP_ANSWER: 42 https://example.org/search-evidence",
      hasSearchResult(body, protocol) ? options.finalTool ? "read_file" : undefined : internalTool);
    writeJsonResponse(res, options.transform?.(response, body, protocol) ?? response);
  });
  return { ...upstream, requests };
}

function sendStreamError(res: ServerResponse, protocol: ClientProtocol, model: unknown, afterOutput: boolean, error: Json = unsupported.error): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(metadata(protocol, model));
  if (afterOutput) res.write(protocol === "openai_responses"
    ? event("response.output_text.delta", { item_id: "msg_partial", output_index: 0, content_index: 0, delta: "VISIBLE_PREFIX" })
    : event("content_block_start", { index: 0, content_block: { type: "text", text: "VISIBLE_PREFIX" } }));
  const timer = setTimeout(() => res.end(event("error", { error })), afterOutput ? 5 : 1100);
  res.once("close", () => clearTimeout(timer));
}

function requestBody(protocol: ClientProtocol, stream = false, model = "synthetic-search-model", ordinaryTool = false): Json {
  const parameters = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };
  return protocol === "anthropic_messages" ? { model, max_tokens: 512, stream,
    messages: [{ role: "user", content: "Find current evidence and answer the question." }],
    tools: [{ type: "web_search_20250305", name: "web_search" },
      ...(ordinaryTool ? [{ name: "read_file", description: "Read a file", input_schema: parameters }] : [])] }
    : { model, stream, store: false, input: [{ role: "user", content: "Find current evidence and answer the question." }],
      tools: [{ type: "web_search" }, ...(ordinaryTool ? [{ type: "function", name: "read_file", description: "Read a file", parameters }] : [])] };
}

function send(appUrl: string, protocol: ClientProtocol, body = requestBody(protocol), headers: Record<string, string> = {}) {
  return postJson(appUrl, protocol === "anthropic_messages" ? "/anthropic/v1/messages" : "/v1/responses", body,
    { "anthropic-version": "2023-06-01", ...headers });
}

async function appFor(modelUrl: string, config: WebSearchFallbackConfig, client: ClientProtocol, upstream: UpstreamProtocol = client) {
  return startApp(modelUrl, modelUrl, { web_search_fallback: config,
    primary: { upstream_protocol: client === "openai_responses" ? upstream : "openai_responses", api_key: "synthetic-model-key" },
    claude: { base_url: modelUrl, api_key: "synthetic-model-key", upstream_protocol: client === "anthropic_messages" ? upstream : "anthropic_messages" } });
}

async function providers(firstResult: unknown = searchResult, secondResult: unknown = searchResult) {
  const order: string[] = [];
  const first = await startMcp("mysearch", firstResult, order);
  const second = await startMcp("tavily", secondResult, order);
  return { first, second, order, config: { mysearch: first.endpoint, tavily: second.endpoint } };
}

describe("native search MCP fallback HTTP contract", () => {
  for (const client of clients) it.each(["zero", "partial", "cache", "missing"])(
    `${client} retains reported native usage without inventing counters or charging remembered requests: %s`, async mode => {
      const nativeUsage = mode === "zero" ? { input_tokens: 0, output_tokens: 0 }
        : mode === "partial" ? { input_tokens: 2 }
          : { input_tokens: 4, output_tokens: 0, total_tokens: 12, cache_read_input_tokens: 6, cache_creation_input_tokens: 2 };
      const mcp = await providers();
      const model = await startModel({ error: { ...unsupported, ...(mode === "missing" ? {} : { usage: nativeUsage }) } });
      const app = await appFor(model.url, mcp.config, client);
      for (const remembered of [false, true]) {
        const response = await send(app.url, client);
        expect(response.status).toBe(200);
        const body = await response.json();
        const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
        const partial = !remembered && mode === "partial";
        const cache = !remembered && mode === "cache";
        expect(body.usage.input_tokens).toBe(cache ? client === "openai_responses" ? 16 : 8 : partial ? 6 : 4);
        expect(body.usage.output_tokens).toBe(partial ? undefined : 6);
        expect(log.input_tokens).toBe(cache ? 16 : partial ? 6 : 4);
        expect(log.output_tokens).toBe(partial ? null : 6);
        if (!partial) expect(log.total_tokens).toBe(cache ? 22 : 10);
      }
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(1);
      expect(model.requests).toHaveLength(5);
    });

  for (const client of clients) for (const native of ["reject", "early_stream_error"] as const) {
    if (native === "early_stream_error" && client === "openai_responses") continue;
    it.each([false, true])(`counts reported native usage before ${native} fallback on ${client} (stream=%s)`, async stream => {
      const mcp = await providers();
      const model = await startModel({ native, error: { ...unsupported, usage: { input_tokens: 2, output_tokens: 0 } } });
      const app = await appFor(model.url, mcp.config, client);
      const reply = await send(app.url, client, requestBody(client, stream));
      expect(reply.status).toBe(200);
      const text = await reply.text();
      const frames = stream ? sseDataFrames(text).map(frame => JSON.parse(frame)) : [];
      const usage = !stream ? JSON.parse(text).usage : client === "openai_responses"
        ? frames.at(-1).response.usage : frames.find(frame => frame.type === "message_delta").usage;
      const log = await waitForLogEntry(app.url, row => row.request_id === reply.headers.get("x-compactgate-request-id"));
      expect(model.requests).toHaveLength(3);
      expect(mcp.order).toEqual(["mysearch"]);
      expect.soft(usage).toMatchObject({ input_tokens: 6, output_tokens: 6 });
      expect.soft(log).toMatchObject({ input_tokens: 6, output_tokens: 6, total_tokens: 12 });
      const stats = await fetchJson<{ summary: { total_tokens: number } }>(app.url + "/api/logs/stats?view=usage", "GET");
      expect.soft(stats.body.summary.total_tokens).toBe(12);
    });
  }
  for (const client of clients) it.each([false, true].flatMap(reverse => [false, true].map(stream => ({ reverse, stream }))))(
    `${client} keeps cache accounting consistent on the wire and in logs (reverse=$reverse, stream=$stream)`, async ({ reverse, stream }) => {
      const mcp = await providers();
      const model = await startModel({ transform: (response, body, protocol) => ({ ...response,
        usage: hasSearchResult(body, protocol) !== reverse
          ? { input_tokens: 12, output_tokens: 3, total_tokens: 15, cache_read_input_tokens: 6,
              input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 } }
          : { input_tokens: 4, output_tokens: 3, total_tokens: 15, cache_read_input_tokens: 6, cache_creation_input_tokens: 2 }
      }) });
      const app = await appFor(model.url, mcp.config, client);
      const reply = await send(app.url, client, requestBody(client, stream));
      expect(reply.status).toBe(200);
      const body = await reply.text();
      const frames = stream ? sseDataFrames(body).map(frame => JSON.parse(frame)) : [];
      const usage = !stream ? JSON.parse(body).usage : client === "openai_responses"
        ? frames.at(-1).response.usage : frames.find(frame => frame.type === "message_delta").usage;
      expect(usage).toMatchObject(client === "openai_responses"
        ? { input_tokens: 24, output_tokens: 6, total_tokens: 30,
            input_tokens_details: { cached_tokens: 12, cache_write_tokens: 4 } }
        : { input_tokens: 8, output_tokens: 6, total_tokens: 30, cache_read_input_tokens: 12, cache_creation_input_tokens: 4 });
      const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "success");
      expect(log).toMatchObject({ input_tokens: 24, output_tokens: 6, cached_input_tokens: 12,
        cache_read_input_tokens: 12, cache_creation_input_tokens: 4, total_tokens: 30, additive_cached_input_tokens: false });
      const stats = await fetchJson<{ summary: { requests: number; total_tokens: number } }>(app.url + "/api/logs/stats?view=usage", "GET");
      expect(stats.response.status).toBe(200);
      expect(stats.body.summary).toMatchObject({ requests: 1, total_tokens: 30 });
      expect(mcp.order).toEqual(["mysearch"]);
    });

  it.each([
    ["openai_responses", "openai_responses"], ["anthropic_messages", "anthropic_messages"],
    ["openai_responses", "openai_chat"], ["anthropic_messages", "openai_responses"]
  ] as const)("honors named ordinary tool choice on %s to %s before searching", async (client, upstream) => {
    const mcp = await providers();
    const model = await startModel();
    const app = await appFor(model.url, mcp.config, client, upstream);
    const body = requestBody(client, false, "synthetic-search-model", true);
    body.tool_choice = client === "anthropic_messages" ? { type: "tool", name: "read_file" } : { type: "function", name: "read_file" };
    const reply = await send(app.url, client, body);
    await reply.text();
    expect({ calls: mcp.order, failed: reply.status >= 400 }).toEqual({ calls: [], failed: true });
  });

  it.each(["openai_responses", "anthropic_messages"] as const)("validates the search call identifier before contacting MCP on %s", async client => {
    const mcp = await providers();
    const model = await startModel({ transform(response, body, protocol) {
      if (!hasSearchResult(body, protocol)) {
        if (protocol === "openai_responses") (response.output as Json[])[0].call_id = "";
        else (response.content as Json[])[0].id = "";
      }
      return response;
    } });
    const app = await appFor(model.url, mcp.config, client);
    const reply = await send(app.url, client);
    await reply.text();
    expect({ calls: mcp.order, failed: reply.status >= 400 }).toEqual({ calls: [], failed: true });
  });

  it.each(clients)("%s delivers a bounded error after an oversized native probe", async client => {
    const mcp = await providers();
    const model = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "large".repeat(2_000_000) } }));
    });
    const app = await appFor(model.url, mcp.config, client);
    const reply = await fetch(app.url + (client === "openai_responses" ? "/v1/responses" : "/anthropic/v1/messages"), { method: "POST", signal: AbortSignal.timeout(4000),
      headers: { "content-type": "application/json" }, body: JSON.stringify(requestBody(client)) });
    expect(reply.status).toBe(502);
    expect(await reply.json()).toMatchObject({ error: expect.stringContaining("buffer limit") });
    expect(mcp.order).toEqual([]);
  });

  it.each([false, true])("reports cache writes across Anthropic aliases on the Responses wire (stream=%s)", async stream => {
    const mcp = await providers();
    const model = await startModel({ transform: (response, body, protocol) => ({ ...response, usage: {
      input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 0,
      ...(hasSearchResult(body, protocol) ? { cache_creation: { ephemeral_5m_input_tokens: 5 } }
        : { cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10 } })
    } }) });
    const app = await appFor(model.url, mcp.config, "openai_responses", "anthropic_messages");
    const res = await send(app.url, "openai_responses", requestBody("openai_responses", stream));
    expect(res.status).toBe(200);
    const text = await res.text();
    const answer = stream ? JSON.parse(sseDataFrames(text).at(-1)!).response : JSON.parse(text);
    expect(answer.usage).toEqual({ input_tokens: 19, output_tokens: 6, total_tokens: 25,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 15 } });
    const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "success");
    expect(log).toMatchObject({ total_tokens: 25, cache_creation_input_tokens: 15 });
    expect(mcp.order).toEqual(["mysearch"]);
  });

  it("keeps native search available after a search option is rejected", async () => {
    const mcp = await providers();
    const native: boolean[] = [];
    const model = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      native.push(hasNativeSearch(body));
      if ((body.tools as Json[])[0]?.external_web_access === false) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", code: "unsupported_parameter",
          param: "tools[0].external_web_access", message: "Unsupported parameter 'external_web_access' for tool 'web_search'." } }, 400);
      } else writeJsonResponse(res, modelResponse("openai_responses", body.model, "NATIVE_ANSWER"));
    });
    const app = await appFor(model.url, mcp.config, "openai_responses");
    const offline = requestBody("openai_responses");
    (offline.tools as Json[])[0].external_web_access = false;
    expect((await send(app.url, "openai_responses", offline)).status).toBe(400);
    const next = await send(app.url, "openai_responses");
    expect(next.status).toBe(200);
    expect(await next.text()).toContain("NATIVE_ANSWER");
    expect(native).toEqual([true, true]);
    expect(mcp.order).toEqual([]);
  });

  it.each([
    { client: "anthropic_messages", upstream: "openai_responses" },
    { client: "anthropic_messages", upstream: "openai_chat" },
    { client: "openai_responses", upstream: "anthropic_messages" }
  ] as const)("keeps $client errors from $upstream search rounds", async ({ client, upstream }) => {
    const mcp = await providers();
    let status = 500;
    let afterSearch = false;
    let streaming = false;
    const message = "synthetic model unavailable";
    const error = upstream === "anthropic_messages"
      ? { type: "error", error: { type: "api_error", message } }
      : { error: { type: "server_error", message } };
    const model = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      if (afterSearch && !hasSearchResult(body, upstream)) {
        writeJsonResponse(res, modelResponse(upstream, body.model, "", internalTool));
      } else if (streaming) {
        res.writeHead(status, { "content-type": "text/event-stream" });
        res.end(event("error", { error: error.error }));
      } else writeJsonResponse(res, error, status);
    });
    const app = await appFor(model.url, mcp.config, client, upstream);
    for (status of [400, 500, 200]) {
      for (streaming of status === 200 ? [false, true] : [false]) {
        afterSearch = false;
        const controlBody = requestBody(client);
        delete controlBody.tools;
        const control = await send(app.url, client, controlBody);
        const expected = await control.text();
        expect(control.status).toBe(status);
        expect(expected).toContain(message);
        for (afterSearch of [false, true]) {
          const response = await send(app.url, client);
          expect(response.status).toBe(status);
          expect(response.headers.get("content-type")).toBe(control.headers.get("content-type"));
          const actual = await response.text();
          if (streaming) {
            const frames = sseDataFrames(actual).map(data => JSON.parse(data));
            const expectedFrames = sseDataFrames(expected).map(data => JSON.parse(data));
            expect(frames.map(frame => frame.type)).toEqual(expectedFrames.map(frame => frame.type));
            if (client === "openai_responses") expect(frames.at(-1)).toMatchObject({ type: "response.failed", response: {
              status: "failed", error: expectedFrames.at(-1).response.error
            } });
            else expect(frames.at(-1)).toEqual(expectedFrames.at(-1));
          } else expect(actual).toBe(expected);
        }
      }
    }
    expect(mcp.first.calls).toHaveLength(4);
    expect(mcp.second.calls).toEqual([]);
  });

  for (const client of clients) {
    it.each([false, true])(`${client} keeps native success untouched (stream=%s)`, async stream => {
      const mcp = await providers();
      const model = await startModel({ native: "success" });
      const app = await appFor(model.url, mcp.config, client);
      const response = await send(app.url, client, requestBody(client, stream));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("NATIVE_ANSWER");
      expect(response.headers.get("x-compactgate-search")).toBeNull();
      expect(mcp.first.methods).toEqual([]);
      expect(mcp.second.methods).toEqual([]);
      expect(model.requests).toHaveLength(1);
      expect(model.requests[0].body.stream).toBe(stream);
      if (stream) expect(text).toBe(nativeSse(client, model.requests[0].body.model));
    });

    it.each([false, true])(`${client} falls back once and remembers unsupported native search (stream=%s)`, async stream => {
      const mcp = await providers();
      const model = await startModel();
      const app = await appFor(model.url, mcp.config, client);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await send(app.url, client, requestBody(client, stream, "synthetic-search-model", true));
        expect(response.status).toBe(200);
        expect(response.headers.get("x-compactgate-search")).toBe("mysearch");
        const text = await response.text();
        expect(text).toContain("MCP_ANSWER");
        expect(text).not.toContain(internalTool);
        expect(text).toContain("https://example.org/search-evidence");
        expect(text).not.toContain("Web search (");
        expect(text).not.toContain("Synthetic source");
        if (stream) {
          expect(response.headers.get("content-type")).toContain("text/event-stream");
          expect(text).toContain(client === "openai_responses" ? "event: response.completed" : "event: message_stop");
        } else expect(JSON.parse(text).usage).toMatchObject({ input_tokens: 4, output_tokens: 6 });
      }
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(1);
      expect(model.requests).toHaveLength(5);
      const fallback = model.requests.filter(request => !hasNativeSearch(request.body));
      expect(fallback.every(request => request.body.stream === false)).toBe(true);
      expect(fallback.every(request => (request.body.tools as Json[]).some(tool => toolName(tool) === "read_file"))).toBe(true);
      expect(fallback.every(request => client === "anthropic_messages"
        ? (request.body.tool_choice as Json).disable_parallel_tool_use === true : request.body.parallel_tool_calls === false)).toBe(true);
      expect(mcp.first.calls.map(call => call.arguments)).toEqual([
        { query: "current synthetic evidence" }, { query: "current synthetic evidence" }
      ]);
      expect(mcp.second.methods).toEqual([]);
      const { body: health } = await fetchJson<{ search_fallback: {
        remembered_unsupported: { count: number; entries: Array<Record<string, unknown>> };
      } }>(`${app.url}/api/health`, "GET");
      expect(health.search_fallback.remembered_unsupported).toMatchObject({
        count: 1,
        entries: [{
          route: client === "openai_responses" ? "codex" : "claude",
          protocol: client,
          tool_type: client === "openai_responses" ? "web_search" : "web_search_20250305",
          model: "synthetic-search-model"
        }]
      });
      expect(health.search_fallback.remembered_unsupported.entries[0].host).toContain("127.0.0.1");
    });

    it(`${client} probes unsupported native search once for concurrent first requests`, async () => {
      const mcp = await providers();
      const model = await startModel({ native: "early_stream_error" });
      const app = await appFor(model.url, mcp.config, client);
      const responses = await Promise.all([send(app.url, client), send(app.url, client)]);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      const texts = await Promise.all(responses.map(response => response.text()));
      expect(texts.every(text => text.includes("MCP_ANSWER"))).toBe(true);
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(1);
      expect(model.requests).toHaveLength(5);
      expect(mcp.order).toEqual(["mysearch", "mysearch"]);
    });

    it(`${client} releases a forced search choice after the search result`, async () => {
      const mcp = await providers();
      const model = await startModel();
      const app = await appFor(model.url, mcp.config, client);
      const body = requestBody(client);
      body.tool_choice = client === "anthropic_messages" ? { type: "tool", name: "web_search" } : { type: "web_search" };
      const response = await send(app.url, client, body);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("MCP_ANSWER");
      const fallback = model.requests.filter(request => !hasNativeSearch(request.body));
      expect(fallback).toHaveLength(2);
      expect(fallback[0].body.tool_choice).toEqual(client === "anthropic_messages"
        ? { type: "tool", name: internalTool, disable_parallel_tool_use: true } : { type: "function", name: internalTool });
      expect(fallback[1].body.tool_choice).toEqual(client === "anthropic_messages"
        ? { type: "auto", disable_parallel_tool_use: true } : "auto");
      expect(mcp.order).toEqual(["mysearch"]);
    });

    it(`${client} does not execute a model search call that violates tool_choice none`, async () => {
      const mcp = await providers();
      const model = await startModel();
      const app = await appFor(model.url, mcp.config, client);
      const body = requestBody(client);
      body.tool_choice = client === "anthropic_messages" ? { type: "none" } : "none";
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await send(app.url, client, body);
        expect(response.status).toBeGreaterThanOrEqual(400);
        await response.text();
      }
      expect(mcp.first.methods).toEqual([]);
      expect(mcp.second.methods).toEqual([]);
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(1);
    });

    it(`${client} permits a normal answer with tool_choice none without calling MCP`, async () => {
      const mcp = await providers();
      const model = await startModel({ transform: (_response, body, protocol) => modelResponse(protocol, body.model, "NO_SEARCH_NEEDED") });
      const app = await appFor(model.url, mcp.config, client);
      const body = requestBody(client);
      body.tool_choice = client === "anthropic_messages" ? { type: "none" } : "none";
      const response = await send(app.url, client, body);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("NO_SEARCH_NEEDED");
      expect(model.requests).toHaveLength(2);
      expect(model.requests[1].body.tool_choice).toEqual(client === "anthropic_messages"
        ? { type: "none" } : "none");
      expect(mcp.first.methods).toEqual([]);
      expect(mcp.second.methods).toEqual([]);
    });

    it(`${client} replays the final answer as full history without private search calls`, async () => {
      const mcp = await providers();
      const model = await startModel({ transform: (response, body, protocol) => {
        const history = JSON.stringify(protocol === "openai_responses" ? body.input : body.messages);
        return history.includes("RECALL_PREVIOUS_SOURCE")
          ? modelResponse(protocol, body.model, "RECALLED_SOURCE: https://example.org/search-evidence") : response;
      } });
      const app = await appFor(model.url, mcp.config, client);
      const firstRequest = requestBody(client);
      const first = await send(app.url, client, firstRequest);
      expect(first.status).toBe(200);
      const answer = await first.json() as Json;
      expect(JSON.stringify(answer)).not.toContain(internalTool);
      const next = requestBody(client);
      if (client === "openai_responses") next.input = [...firstRequest.input as Json[], ...answer.output as Json[],
        { role: "user", content: "RECALL_PREVIOUS_SOURCE: repeat the source from your answer." }];
      else next.messages = [...firstRequest.messages as Json[], { role: "assistant", content: answer.content },
        { role: "user", content: "RECALL_PREVIOUS_SOURCE: repeat the source from your answer." }];
      const second = await send(app.url, client, next);
      expect(second.status).toBe(200);
      expect(await second.text()).toContain("RECALLED_SOURCE");
      expect(mcp.order).toEqual(["mysearch"]);
      expect(model.requests).toHaveLength(4);
      const continuation = model.requests[2].body;
      expect(hasSearchResult(continuation, client)).toBe(true);
      expect(JSON.stringify(client === "openai_responses" ? continuation.input : continuation.messages))
        .toContain("https://example.org/search-evidence");
      const replay = model.requests[3].body;
      const history = JSON.stringify(client === "openai_responses" ? replay.input : replay.messages);
      expect(history).toContain("https://example.org/search-evidence");
      expect(history).not.toContain(internalTool);
      expect(history).not.toContain("function_call_output");
      expect(history).not.toContain("tool_result");
    });

    it.each(["search", "answer"])(`${client} leaves aggregate usage unknown when the %s round omits usage`, async missing => {
      const mcp = await providers();
      const model = await startModel({ transform: (response, body, protocol) => {
        if (hasSearchResult(body, protocol) === (missing === "answer")) delete response.usage;
        return response;
      } });
      const app = await appFor(model.url, mcp.config, client);
      const response = await send(app.url, client);
      expect(response.status).toBe(200);
      const answer = await response.json() as Json;
      expect(JSON.stringify(answer)).toContain("MCP_ANSWER");
      expect(answer.usage ?? {}).not.toHaveProperty("input_tokens");
      expect(answer.usage ?? {}).not.toHaveProperty("output_tokens");
      expect(answer.usage ?? {}).not.toHaveProperty("total_tokens");
      const entry = await waitForLogEntry(app.url, log => log.web_search_recovery?.outcome === "success");
      expect(entry.input_tokens).toBeNull();
      expect(entry.output_tokens).toBeNull();
      expect(entry.total_tokens).toBeNull();
    });

    it(`${client} retains capability across restart while a changed model is probed again`, async () => {
      const mcp = await providers();
      const model = await startModel();
      const app = await appFor(model.url, mcp.config, client);
      expect((await send(app.url, client)).status).toBe(200);
      await app.close();
      const restarted = await startAppInDir(app.dir, model.url, model.url);
      expect((await send(restarted.url, client)).status).toBe(200);
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(1);
      expect((await send(restarted.url, client, requestBody(client, false, "another-search-model"))).status).toBe(200);
      const native = model.requests.filter(request => hasNativeSearch(request.body));
      expect(native.map(request => request.body.model)).toEqual(["synthetic-search-model", "another-search-model"]);
    });

    it(`${client} calls Tavily only after MySearch reports failure`, async () => {
      const mcp = await providers(toolFailure);
      const model = await startModel();
      const app = await appFor(model.url, mcp.config, client);
      const response = await send(app.url, client);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("MCP_ANSWER");
      expect(response.headers.get("x-compactgate-search")).toBe("tavily");
      expect(mcp.order).toEqual(["mysearch", "tavily"]);
    });

    it(`${client} preserves the first native error when both MCPs fail and reports later failures`, async () => {
      const mcp = await providers(toolFailure, toolFailure);
      const model = await startModel();
      const app = await appFor(model.url, mcp.config, client);
      const original = await send(app.url, client);
      expect(original.status).toBe(400);
      expect(await original.json()).toEqual(unsupported);
      expect(original.headers.get("x-compactgate-search")).toBe("unavailable");
      const remembered = await send(app.url, client);
      expect(remembered.status).toBe(502);
      expect(await remembered.text()).toContain("MCP search failed");
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(1);
      expect(mcp.order).toEqual(["mysearch", "tavily", "mysearch", "tavily"]);
    });

    it.each(["web_search API key is unauthorized", "web_search quota exceeded", "invalid max_uses for web_search"])(
      `${client} does not treat unrelated 400 as lack of search support: %s`, async message => {
        const mcp = await providers();
        const error = { error: { type: "invalid_request_error", message } };
        const model = await startModel({ error });
        const app = await appFor(model.url, mcp.config, client);
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await send(app.url, client);
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual(error);
        }
        expect(model.requests).toHaveLength(2);
        expect(model.requests.every(request => hasNativeSearch(request.body))).toBe(true);
        expect(mcp.first.methods).toEqual([]);
        expect(mcp.second.methods).toEqual([]);
      });

    it(`${client} recovers a delayed unsupported SSE error before output`, async () => {
      const mcp = await providers();
      const model = await startModel({ native: "early_stream_error" });
      const app = await appFor(model.url, mcp.config, client);
      const response = await send(app.url, client, requestBody(client, true));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("MCP_ANSWER");
      expect(text).not.toContain("cannot run on this upstream");
      expect(text).not.toContain(internalTool);
      expect(mcp.order).toEqual(["mysearch"]);
    });

    it(`${client} never replaces an SSE failure after visible output or remembers it as unsupported`, async () => {
      const mcp = await providers();
      const model = await startModel({ native: "late_stream_error" });
      const app = await appFor(model.url, mcp.config, client);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await send(app.url, client, requestBody(client, true));
        const text = await response.text();
        expect(text).toContain("VISIBLE_PREFIX");
        expect(text).toContain("cannot run on this upstream");
      }
      expect(model.requests).toHaveLength(2);
      expect(mcp.first.methods).toEqual([]);
      expect(mcp.second.methods).toEqual([]);
    });

    it(`${client} returns ordinary client tool calls after search without executing them`, async () => {
      const mcp = await providers();
      const model = await startModel({ finalTool: true });
      const app = await appFor(model.url, mcp.config, client);
      const response = await send(app.url, client, requestBody(client, false, "synthetic-search-model", true));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("read_file");
      expect(text).toContain("README.md");
      expect(text).not.toContain(internalTool);
      expect(mcp.order).toEqual(["mysearch"]);
      expect(model.requests).toHaveLength(3);
    });
  }

  for (const mode of ["auto", "required"] as const) {
    for (const allowOther of [false, true]) {
      it.each([1, 2])(`preserves allowed_tools ${mode} and other tools=${allowOther} after search (max_uses=%i)`, async maxUses => {
        const mcp = await providers();
        const model = await startModel({ finalTool: allowOther });
        const app = await appFor(model.url, mcp.config, "openai_responses");
        const body = requestBody("openai_responses", false, "synthetic-search-model", true);
        (body.tools as Json[])[0].max_uses = maxUses;
        body.tool_choice = { type: "allowed_tools", mode, tools: [
          { type: "web_search" }, ...(allowOther ? [{ type: "function", name: "read_file" }] : [])
        ] };
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await send(app.url, "openai_responses", body);
          expect(response.status).toBe(200);
          expect(await response.text()).toContain(allowOther ? "read_file" : "MCP_ANSWER");
        }
        const fallback = model.requests.filter(request => !hasNativeSearch(request.body));
        const tools = [{ type: "function", name: internalTool }, ...(allowOther ? [{ type: "function", name: "read_file" }] : [])];
        const remaining = maxUses === 1 ? tools.slice(1) : tools;
        expect(fallback.map(request => request.body.tool_choice)).toEqual([
          { type: "allowed_tools", mode, tools }, remaining.length ? { type: "allowed_tools", mode: "auto", tools: remaining } : "none",
          { type: "allowed_tools", mode, tools }, remaining.length ? { type: "allowed_tools", mode: "auto", tools: remaining } : "none"
        ]);
        expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(1);
        expect(mcp.order).toEqual(["mysearch", "mysearch"]);
      });
    }
  }

  it("does not execute search when allowed_tools excludes it", async () => {
    const mcp = await providers();
    const model = await startModel();
    const app = await appFor(model.url, mcp.config, "openai_responses");
    const body = requestBody("openai_responses", false, "synthetic-search-model", true);
    body.tool_choice = { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "read_file" }] };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send(app.url, "openai_responses", body);
      expect(response.status).toBeGreaterThanOrEqual(400);
      await response.text();
    }
    expect(mcp.first.methods).toEqual([]);
    expect(mcp.second.methods).toEqual([]);
  });

  it("allows an answer without search while retaining allowed_tools", async () => {
    const mcp = await providers();
    const model = await startModel({ transform: (_response, body, protocol) => modelResponse(protocol, body.model, "NO_SEARCH_NEEDED") });
    const app = await appFor(model.url, mcp.config, "openai_responses");
    const body = requestBody("openai_responses");
    body.tool_choice = { type: "allowed_tools", mode: "auto", tools: [{ type: "web_search" }] };
    const response = await send(app.url, "openai_responses", body);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("NO_SEARCH_NEEDED");
    expect(mcp.first.methods).toEqual([]);
    expect(mcp.second.methods).toEqual([]);
  });

  it("does not share unsupported evidence between explicit profiles with identical upstream settings", async () => {
    const mcp = await providers();
    const model = await startModel();
    const app = await appFor(model.url, mcp.config, "openai_responses");
    const ids: string[] = [];
    for (const name of ["Synthetic search A", "Synthetic search B"]) {
      const saved = await fetchJson<PublicConfig>(`${app.url}/api/config/profiles`, "POST", { name,
        config: { primary: { base_url: model.url, api_key: "synthetic-model-key", model_override: "same-model" },
          compact: { base_url: model.url, api_key: "synthetic-model-key" } } });
      expect(saved.response.status).toBe(200);
      ids.push(saved.body.profiles.find(profile => profile.name === name)!.id);
    }
    for (const id of [ids[0], ids[0], ids[1], ids[1]]) {
      const response = await send(app.url, "openai_responses", requestBody("openai_responses"), { "x-compactgate-profile": id });
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(2);
    expect(mcp.order).toEqual(["mysearch", "mysearch", "mysearch", "mysearch"]);
  });

  it.each([
    ["openai_responses", "openai_chat"], ["openai_responses", "anthropic_messages"],
    ["anthropic_messages", "openai_chat"], ["anthropic_messages", "openai_responses"]
  ] as const)("bridges %s search to %s through MCP before protocol conversion", async (client, upstream) => {
    const mcp = await providers();
    const model = await startModel();
    const app = await appFor(model.url, mcp.config, client, upstream);
    const response = await send(app.url, client, requestBody(client, true, "synthetic-search-model", true));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("MCP_ANSWER");
    expect(text).not.toContain(internalTool);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain(client === "openai_responses" ? "event: response.completed" : "event: message_stop");
    expect(model.requests).toHaveLength(2);
    expect(model.requests.every(request => request.protocol === upstream && !hasNativeSearch(request.body))).toBe(true);
    expect(model.requests.every(request => (request.body.tools as Json[]).some(tool => toolName(tool) === "read_file"))).toBe(true);
    expect(mcp.order).toEqual(["mysearch"]);
  });

  it.each(clients)("preserves Chat reasoning_content across a %s search tool round", async client => {
    const mcp = await providers();
    const model = await startModel({ transform: (response, body, protocol) => {
      if (!hasSearchResult(body, protocol)) ((response.choices as Json[])[0].message as Json).reasoning_content = "SYNTHETIC_SEARCH_REASONING";
      return response;
    } });
    const app = await appFor(model.url, mcp.config, client, "openai_chat");
    const response = await send(app.url, client);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("MCP_ANSWER");
    expect(model.requests).toHaveLength(2);
    const messages = model.requests[1].body.messages as Json[];
    const call = messages.find(message => message.role === "assistant" && Array.isArray(message.tool_calls));
    expect(call?.reasoning_content).toBe("SYNTHETIC_SEARCH_REASONING");
    expect(messages.find(message => message.role === "tool")?.content).toContain("https://example.org/search-evidence");
    expect(mcp.order).toEqual(["mysearch"]);
  });

  for (const client of clients) {
    it(`${client} search_failure falls back on a non-unsupported native failure without remembering`, async () => {
      const mcp = await providers();
      const model = await startModel({ nativeStatus: 502,
        error: { error: { type: "server_error", message: "The origin web server returned a bad gateway." } } });
      const app = await appFor(model.url, { ...mcp.config, on_error: "search_failure" }, client);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await send(app.url, client, requestBody(client, true));
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain("MCP_ANSWER");
        expect(text).not.toContain(internalTool);
        expect(response.headers.get("x-compactgate-search")).toBe("mysearch");
      }
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(2);
      expect(mcp.order).toEqual(["mysearch", "mysearch"]);
      const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "success");
      expect(log.web_search_recovery).toMatchObject({
        reason: "native_error", native_status: 502, providers: ["mysearch"], searches: 1, outcome: "success"
      });
      expect(log.web_search_recovery?.native_error).toContain("502");
    });

    it(`${client} search_failure recovers a non-unsupported pre-output SSE error`, async () => {
      const mcp = await providers();
      const model = await startModel({ native: "early_stream_error",
        streamError: { type: "server_error", message: "all upstream models failed (api_error)" } });
      const app = await appFor(model.url, { ...mcp.config, on_error: "search_failure" }, client);
      const response = await send(app.url, client, requestBody(client, true));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("MCP_ANSWER");
      expect(text).not.toContain("all upstream models failed");
      expect(mcp.order).toEqual(["mysearch"]);
      const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "success");
      expect(log.web_search_recovery).toMatchObject({ reason: "native_error", native_status: 200 });
      expect(log.web_search_recovery?.native_error).toContain("all upstream models failed");
    });

    it(`${client} search_failure does not replace credential or rate-limit failures`, async () => {
      const mcp = await providers();
      const error = { error: { type: "authentication_error", message: "synthetic invalid api key" } };
      const model = await startModel({ nativeStatus: 401, error });
      const app = await appFor(model.url, { ...mcp.config, on_error: "search_failure" }, client);
      const response = await send(app.url, client);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(error);
      expect(mcp.first.methods).toEqual([]);
      expect(mcp.second.methods).toEqual([]);
      expect(model.requests).toHaveLength(1);
    });

    it(`${client} default policy keeps a non-unsupported 502 as a native error`, async () => {
      const mcp = await providers();
      const error = { error: { type: "server_error", message: "The origin web server returned a bad gateway." } };
      const model = await startModel({ nativeStatus: 502, error });
      const app = await appFor(model.url, mcp.config, client);
      const response = await send(app.url, client);
      expect(response.status).toBe(502);
      await response.text();
      expect(mcp.first.methods).toEqual([]);
      expect(mcp.second.methods).toEqual([]);
      expect(model.requests).toHaveLength(1);
    });

    it(`${client} always uses MCP without sending a native search request`, async () => {
      const mcp = await providers();
      const model = await startModel();
      const app = await appFor(model.url, { ...mcp.config, on_error: "always" }, client);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await send(app.url, client, requestBody(client, true));
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain("MCP_ANSWER");
        expect(text).not.toContain(internalTool);
        expect(response.headers.get("x-compactgate-search")).toBe("mysearch");
      }
      expect(model.requests.filter(request => hasNativeSearch(request.body))).toHaveLength(0);
      expect(mcp.order).toEqual(["mysearch", "mysearch"]);
      const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "success");
      expect(log.web_search_recovery).toMatchObject({
        reason: "always", native_status: null, providers: ["mysearch"], searches: 1, outcome: "success"
      });
    });

    it(`${client} fails when the upstream ignores a forced search choice`, async () => {
      const mcp = await providers();
      const model = await startModel({ transform: (_response, body, protocol) =>
        modelResponse(protocol, body.model, hasSearchResult(body, protocol) ? "MCP_ANSWER" : "NO_SEARCH_CALL") });
      const app = await appFor(model.url, mcp.config, client);
      const body = requestBody(client);
      body.tool_choice = client === "anthropic_messages" ? { type: "tool", name: "web_search" } : { type: "web_search" };
      const response = await send(app.url, client, body);
      expect(response.status).toBeGreaterThanOrEqual(400);
      await response.text();
      expect(mcp.first.methods).toEqual([]);
      expect(mcp.second.methods).toEqual([]);
      const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "failed");
      expect(log.error_summary).toContain("ignored the forced search tool");
    });
  }

  it("caps internal searches with web_search_fallback.max_searches", async () => {
    const mcp = await providers();
    const model = await startModel({ transform: (_response, body, protocol) =>
      modelResponse(protocol, body.model, "MCP_ANSWER", internalTool) });
    const app = await appFor(model.url, { ...mcp.config, max_searches: 2 }, "openai_responses");
    const body = requestBody("openai_responses");
    (body.tools as Json[])[0].max_uses = 8;
    const response = await send(app.url, "openai_responses", body);
    expect(response.status).toBeGreaterThanOrEqual(400);
    await response.text();
    expect(mcp.order).toEqual(["mysearch", "mysearch"]);
    const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "failed");
    expect(log.web_search_recovery).toMatchObject({ searches: 2, outcome: "failed" });
    expect(log.error_summary).toContain("exceeded the requested search limit");
  });

  it("honors a smaller tool max_uses under a larger max_searches", async () => {
    const mcp = await providers();
    const model = await startModel({ transform: (_response, body, protocol) =>
      modelResponse(protocol, body.model, "MCP_ANSWER", internalTool) });
    const app = await appFor(model.url, { ...mcp.config, max_searches: 8 }, "openai_responses");
    const body = requestBody("openai_responses");
    (body.tools as Json[])[0].max_uses = 1;
    const response = await send(app.url, "openai_responses", body);
    expect(response.status).toBeGreaterThanOrEqual(400);
    await response.text();
    expect(mcp.order).toEqual(["mysearch"]);
  });
});
