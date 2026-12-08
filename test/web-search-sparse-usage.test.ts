import { expect, it } from "vitest";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

type Json = Record<string, unknown>;
const search = { type: "function_call", id: "fc_search", call_id: "call_search", name: "compactgate_web_search", arguments: '{"query":"synthetic evidence"}' };
const answer = { type: "message", id: "msg_answer", role: "assistant", content: [{ type: "output_text", text: "SEARCH_ANSWER", annotations: [] }] };

async function fixtureMcp() {
  let calls = 0;
  const upstream = await startUpstream(async (req, res) => {
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    const message = JSON.parse(await captureBody(req)) as Json;
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const params = message.params as Json;
    const result = message.method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "synthetic-search", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] }
        : (calls++, { content: [{ type: "text", text: "Synthetic evidence." }] });
    writeJsonResponse(res, { jsonrpc: "2.0", id: message.id, result });
  });
  return { calls: () => calls, config: {
    mysearch: { url: upstream.url, authorization_env: "", tool_name: "search" },
    tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
  } };
}

for (const scope of ["codex", "claude"] as const) for (const stream of [false, true]) {
  it.each(["complete", "sparse", "zero", "nested", "null", "unknown", "collapsed", "padding", "partial-aggregate"])(
    `${scope} preserves streamed usage across search rounds clientStream=${stream}: %s`, async kind => {
    const mcp = await fixtureMcp();
    let rounds = 0;
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      if ((body.tools as Json[]).some(tool => tool.type === "web_search")) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
        return;
      }
      const id = `resp_${++rounds}`;
      const output = rounds === 1 ? [search] : [answer];
      const initial = kind === "unknown" ? undefined : { input_tokens: 123, output_tokens: kind === "null" || kind === "padding" ? 45 : 0,
        ...(kind === "collapsed" ? { cache_read_input_tokens: 20, cache_creation_input_tokens: 40 } : {}),
        ...(kind === "partial-aggregate" ? { cached_input_tokens: 60, cache_creation_input_tokens: 40 } : {}),
        ...(kind === "nested" ? { input_tokens_details: { cached_tokens: 20 } } : {}) };
      const usage = kind === "unknown" ? undefined : kind === "null" ? null
        : kind === "padding" ? { input_tokens: 0, output_tokens: 0,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0, text_tokens: 123 },
          server_tool_use: { web_search_requests: 1 }, output_tokens_details: { accepted_prediction_tokens: 2 } }
        : kind === "collapsed" ? { input_tokens: 0, cache_read_input_tokens: 183, cache_creation_input_tokens: 0, output_tokens: 45 }
        : kind === "complete" ? { input_tokens: 123, output_tokens: 45 }
        : kind === "zero" ? { input_tokens: 0, output_tokens: 45 }
        : kind === "nested" ? { output_tokens: 45, input_tokens_details: { cache_write_tokens: 10 } }
        : { output_tokens: 45 };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ type: "response.created", response: { id, model: "synthetic", status: "in_progress", output: [], usage: initial } })}\n\n` +
        `data: ${JSON.stringify({ type: "response.completed", response: { id, model: "synthetic", status: "completed", output, usage } })}\n\n`);
    });
    const route = { base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: "" };
    const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route }, web_search_fallback: mcp.config });
    const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages", scope === "codex"
      ? { model: "synthetic", input: "Search.", stream, tools: [{ type: "web_search" }] }
      : { model: "synthetic", max_tokens: 256, stream, messages: [{ role: "user", content: "Search." }], tools: [{ type: "web_search_20250305", name: "web_search" }] });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("SEARCH_ANSWER");
    expect(mcp.calls()).toBe(1);
    expect(rounds).toBe(2);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    const events = stream ? sseDataFrames(text).map(frame => JSON.parse(frame)) : [];
    const delivered = stream ? scope === "codex"
      ? events.find(event => event.type === "response.completed").response
      : events.find(event => event.type === "message_delta") : JSON.parse(text);
    if (kind === "unknown") {
      expect(log).toMatchObject({ input_tokens: null, output_tokens: null, total_tokens: null });
      expect(delivered.usage).toEqual({});
    } else {
      const additive = kind === "collapsed" || kind === "partial-aggregate";
      expect(log).toMatchObject({ input_tokens: 246, output_tokens: 90, total_tokens: additive ? 456 : 336 });
      expect(delivered.usage).toMatchObject({ input_tokens: scope === "claude" && kind === "nested" ? 186
        : scope === "codex" && additive ? 366 : 246,
        output_tokens: 90, total_tokens: additive ? 456 : 336 });
      if (kind === "nested") expect(delivered.usage).toMatchObject(scope === "codex"
        ? { input_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 } }
        : { cache_read_input_tokens: 40, cache_creation_input_tokens: 20 });
      if (kind === "collapsed") expect(delivered.usage).toMatchObject(scope === "codex"
        ? { input_tokens_details: { cached_tokens: 40, cache_write_tokens: 80 } }
        : { cache_read_input_tokens: 40, cache_creation_input_tokens: 80 });
      if (kind === "padding" || kind === "partial-aggregate") {
        expect(scope === "codex" ? delivered.usage.input_tokens_details?.cached_tokens : delivered.usage.cache_read_input_tokens).toBeUndefined();
        expect(scope === "codex" ? delivered.usage.input_tokens_details?.cache_write_tokens : delivered.usage.cache_creation_input_tokens)
          .toBe(kind === "padding" ? undefined : 80);
        if (scope === "claude" && kind === "partial-aggregate") expect(delivered.usage.cached_input_tokens).toBe(120);
      }
      if (kind === "padding" && scope === "codex") expect(delivered.usage).toMatchObject({
        input_tokens_details: { text_tokens: 246 }, server_tool_use: { web_search_requests: 2 },
        output_tokens_details: { accepted_prediction_tokens: 4 }
      });
    }
  });
}
