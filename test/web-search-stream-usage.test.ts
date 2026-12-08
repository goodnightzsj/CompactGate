import { expect, it } from "vitest";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

type Json = Record<string, unknown>;
const searchName = "compactgate_web_search";

async function mcpFixture() {
  let calls = 0;
  const server = await startUpstream(async (req, res) => {
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    const message = JSON.parse(await captureBody(req));
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "synthetic-search", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] }
        : (calls++, { content: [{ type: "text", text: "Synthetic evidence." }] });
    writeJsonResponse(res, { jsonrpc: "2.0", id: message.id, result });
  });
  return { calls: () => calls, config: {
    mysearch: { url: server.url, authorization_env: "", tool_name: "search" },
    tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
  } };
}

const wire = (events: Json[]) => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const request = (scope: "codex" | "claude", stream: boolean) => scope === "codex"
  ? { model: "synthetic", input: "Search.", stream, tools: [{ type: "web_search" }] }
  : { model: "synthetic", max_tokens: 256, messages: [{ role: "user", content: "Search." }], stream,
    tools: [{ type: "web_search_20250305", name: "web_search" }] };
function delivered(text: string, scope: "codex" | "claude", stream: boolean): Json {
  if (!stream) return JSON.parse(text);
  const events = sseDataFrames(text).map(value => JSON.parse(value));
  return scope === "codex" ? events.find(event => event.type === "response.completed").response
    : events.find(event => event.type === "message_delta");
}

for (const scope of ["codex", "claude"] as const) for (const stream of [false, true]) {
  it.each(["complete", "collapsed", "padding", "null", "ttl", "partial-ttl", "alias"])(`Anthropic search usage agrees with log: ${scope}/${stream}/%s`, async kind => {
    const mcp = await mcpFixture();
    let rounds = 0;
    const upstream = await startUpstream(async (req, res) => {
      const body: Json = JSON.parse(await captureBody(req));
      if ((body.tools as Json[]).some((tool: Json) => String(tool.type).startsWith("web_search"))) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
        return;
      }
      const search = ++rounds === 1;
      const start = { input_tokens: 100, output_tokens: kind === "padding" || kind === "null" ? 5 : 0,
        ...(kind === "padding" ? {} : { cache_read_input_tokens: 900,
          ...(kind === "ttl" ? { cache_creation: { ephemeral_5m_input_tokens: 30 } }
            : kind === "alias" ? { cache_write_tokens: 40 } : { cache_creation_input_tokens: 50 }) }) };
      const end = kind === "null" ? null
        : kind === "ttl" ? { output_tokens: 5, cache_creation: { ephemeral_1h_input_tokens: 20 } }
        : kind === "partial-ttl" ? { output_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 30 } }
        : kind === "alias" ? { output_tokens: 5, cacheCreationTokens: 50 }
        : kind === "padding" ? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
        : kind === "collapsed" ? { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 1050, cache_creation_input_tokens: 0 }
        : { ...start, output_tokens: 5 };
      const block = search ? { type: "tool_use", id: "tool_search", name: searchName, input: { query: "synthetic evidence" } }
        : { type: "text", text: "SEARCH_ANSWER" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire([
        { type: "message_start", message: { id: `msg_${rounds}`, type: "message", role: "assistant", model: "synthetic", content: [], stop_reason: null, usage: start } },
        { type: "content_block_start", index: 0, content_block: block },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: search ? "tool_use" : "end_turn" }, usage: end },
        { type: "message_stop" }
      ]));
    });
    const route = { base_url: upstream.url, upstream_protocol: "anthropic_messages", api_key: "synthetic", api_key_env: "" };
    const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route }, web_search_fallback: mcp.config });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", request(scope, stream));
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_ANSWER");
    expect(mcp.calls()).toBe(1);
    expect(rounds).toBe(2);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    const output = delivered(text, scope, stream).usage as Json;
    const total = kind === "padding" ? 210 : 2110;
    expect(log.total_tokens).toBe(total);
    expect(output.total_tokens).toBe(total);
    if (kind === "padding") {
      expect(scope === "codex" ? (output.input_tokens_details as Json | undefined)?.cached_tokens : output.cache_read_input_tokens).toBeUndefined();
    } else {
      expect(scope === "codex" ? (output.input_tokens_details as Json | undefined)?.cached_tokens : output.cache_read_input_tokens).toBe(1800);
      expect(scope === "codex" ? (output.input_tokens_details as Json | undefined)?.cache_write_tokens : output.cache_creation_input_tokens).toBe(100);
      if (scope === "claude" && kind === "ttl") expect(output.cache_creation)
        .toEqual({ ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 });
    }
  });
}

for (const scope of ["codex", "claude"] as const) for (const stream of [false, true]) {
  it.each([false, true])(`Retried Responses search usage agrees with log: ${scope}/${stream}/collapsed=%s`, async collapsed => {
    const mcp = await mcpFixture();
    let rounds = 0;
    const upstream = await startUpstream(async (req, res) => {
      const body: Json = JSON.parse(await captureBody(req));
      if ((body.tools as Json[]).some((tool: Json) => String(tool.type).startsWith("web_search"))) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
        return;
      }
      const response = (output: Json[]) => ({ id: `resp_${rounds}`, status: "completed", model: "synthetic", output,
        usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
      if (++rounds === 1) {
        writeJsonResponse(res, response([
          { type: "reasoning", id: "rs_synthetic", summary: [], encrypted_content: "synthetic-rejected-state" },
          { type: "function_call", id: "fc_search", call_id: "call_search", name: searchName, arguments: '{"query":"synthetic evidence"}' }
        ]));
      } else if ((body.input as Json[]).some(item => item.encrypted_content)) {
        const start = { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 };
        const end = collapsed ? { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 1050, cache_creation_input_tokens: 0 }
          : { ...start, output_tokens: 5 };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(wire([
          { type: "response.created", response: { id: "resp_retry", status: "in_progress", output: [], usage: start } },
          { type: "response.failed", response: { id: "resp_retry", status: "failed", output: [], usage: end,
            error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "The encrypted content could not be verified." } } }
        ]));
      } else writeJsonResponse(res, response([
        { type: "message", role: "assistant", id: "msg_answer", content: [{ type: "output_text", text: "SEARCH_RECOVERED", annotations: [] }] }
      ]));
    });
    const route = { base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: "" };
    const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route }, web_search_fallback: mcp.config });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", request(scope, stream));
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_RECOVERED");
    expect(rounds).toBe(3);
    expect(mcp.calls()).toBe(1);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    const output = delivered(text, scope, stream).usage as Json;
    expect(log.total_tokens).toBe(1073);
    expect(output.total_tokens).toBe(1073);
    expect(scope === "codex" ? (output.input_tokens_details as Json | undefined)?.cached_tokens : output.cache_read_input_tokens).toBe(900);
  });
}

for (const protocol of ["openai_responses", "anthropic_messages"] as const)
for (const scope of ["codex", "claude"] as const) for (const stream of [false, true]) {
  it.each([false, true])(`Search output details ${protocol} ignore zero padding: ${scope}/${stream}/known=%s`, async known => {
    const mcp = await mcpFixture();
    let rounds = 0;
    const upstream = await startUpstream(async (req, res) => {
      const body: Json = JSON.parse(await captureBody(req));
      if ((body.tools as Json[]).some((tool: Json) => String(tool.type).startsWith("web_search"))) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
        return;
      }
      const id = `resp_${++rounds}`;
      const initialUsage = { input_tokens: 100, output_tokens: 5,
        ...(known ? { output_tokens_details: { cached_tokens: 2, reasoning_tokens: 3 } } : {}) };
      const finalUsage = { input_tokens: 0, output_tokens: 0, output_tokens_details: { cached_tokens: 0, reasoning_tokens: 0 } };
      const output = rounds === 1
        ? [{ type: "function_call", id: "fc_search", call_id: "call_search", name: searchName, arguments: '{"query":"synthetic evidence"}' }]
        : [{ type: "message", role: "assistant", id: "msg_answer", content: [{ type: "output_text", text: "SEARCH_DETAILS", annotations: [] }] }];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire(protocol === "anthropic_messages" ? [
        { type: "message_start", message: { id, type: "message", role: "assistant", model: "synthetic", content: [], usage: initialUsage } },
        { type: "content_block_start", index: 0, content_block: rounds === 1
          ? { type: "tool_use", id: "call_search", name: searchName, input: { query: "synthetic evidence" } }
          : { type: "text", text: "SEARCH_DETAILS" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: rounds === 1 ? "tool_use" : "end_turn" }, usage: finalUsage },
        { type: "message_stop" }
      ] : [
        { type: "response.created", response: { id, status: "in_progress", output: [], usage: initialUsage } },
        { type: "response.completed", response: { id, model: "synthetic", status: "completed", output,
          usage: finalUsage } }
      ]));
    });
    const route = { base_url: upstream.url, upstream_protocol: protocol, api_key: "synthetic", api_key_env: "" };
    const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route }, web_search_fallback: mcp.config });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", request(scope, stream));
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_DETAILS");
    expect(mcp.calls()).toBe(1);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    const output = delivered(text, scope, stream).usage as Json;
    expect(log.total_tokens).toBe(210);
    expect(log.reasoning_tokens).toBe(known ? 6 : null);
    expect(log.cached_output_tokens).toBe(known ? 4 : null);
    expect(output.total_tokens).toBe(210);
    expect({
      reasoning: scope === "codex" ? (output.output_tokens_details as Json | undefined)?.reasoning_tokens : (output.output_tokens_details as Json | undefined)?.thinking_tokens,
      cached: (output.output_tokens_details as Json | undefined)?.cached_tokens
    }).toEqual({ reasoning: known ? 6 : undefined, cached: known ? 4 : undefined });
  });
}
