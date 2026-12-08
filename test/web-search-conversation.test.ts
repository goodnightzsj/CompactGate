import { expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

type Json = Record<string, unknown>;
const searchCall = { type: "function_call", id: "fc_search", call_id: "call_search", name: "compactgate_web_search", arguments: '{"query":"synthetic evidence"}' };
const answer = { type: "message", id: "msg_answer", role: "assistant", content: [{ type: "output_text", text: "SEARCH_ANSWER", annotations: [] }] };
const nativeRejected = { error: { type: "invalid_request_error", message: "web_search is not supported" } };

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

it.each([false, true])("accepts complete Responses SSE search rounds with a trailing DONE marker=%s", async trailingDone => {
  const mcp = await fixtureMcp();
  let round = 0;
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse(await captureBody(req)) as Json;
    if ((body.tools as Json[]).some(tool => tool.type === "web_search")) {
      writeJsonResponse(res, nativeRejected, 400); return;
    }
    const response = { id: `resp_${++round}`, status: "completed", output: round === 1 ? [searchCall] : [answer] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n${trailingDone ? "data: [DONE]\n\n" : ""}`);
  });
  const app = await startApp(upstream.url, undefined, { web_search_fallback: mcp.config });
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Search.", tools: [{ type: "web_search" }] });
  const text = await response.text();
  const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  expect(response.status, JSON.stringify({ text, error: log.error_summary, recovery: log.web_search_recovery })).toBe(200);
  expect(text).toContain("SEARCH_ANSWER");
  expect(mcp.calls()).toBe(1);
});

it.each(["string", "object", "none", "null", "previous"])("does not replay conversation-owned input/output during search: %s", async conversationForm => {
  const mcp = await fixtureMcp();
  const rounds: Json[] = [];
  const stored: Json[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse(await captureBody(req)) as Json;
    if ((body.tools as Json[]).some(tool => tool.type === "web_search")) {
      writeJsonResponse(res, nativeRejected, 400); return;
    }
    rounds.push(body);
    const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input as Json[];
    const output = rounds.length <= 2 ? [{ ...searchCall, id: `fc_${rounds.length}`, call_id: `call_${rounds.length}` }] : [answer];
    // Responses conversation contract: input and output are appended after completion.
    if (body.conversation) stored.push(...input, ...output);
    writeJsonResponse(res, { id: `resp_${rounds.length}`, status: "completed", output });
  });
  const app = await startApp(upstream.url, undefined, { web_search_fallback: mcp.config });
  const conversation = conversationForm === "string" ? "conv_synthetic" : conversationForm === "object" ? { id: "conv_synthetic" }
    : conversationForm === "null" ? null : undefined;
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Search.", tools: [{ type: "web_search" }],
    conversation, ...(conversationForm === "previous" ? { previous_response_id: "resp_previous" } : {}) });
  expect(response.status, await response.text()).toBe(200);
  expect(mcp.calls()).toBe(2);
  expect(rounds).toHaveLength(3);
  if (!conversation) {
    expect(rounds[1].input).toEqual([{ role: "user", content: "Search." }, { ...searchCall, id: "fc_1", call_id: "call_1" },
      { type: "function_call_output", call_id: "call_1", output: "Synthetic evidence." }]);
    expect(rounds[2].input).toEqual([...rounds[1].input as Json[], { ...searchCall, id: "fc_2", call_id: "call_2" },
      { type: "function_call_output", call_id: "call_2", output: "Synthetic evidence." }]);
    if (conversationForm === "previous") expect(rounds.map(round => round.previous_response_id)).toEqual(Array(3).fill("resp_previous"));
  } else {
    for (let round = 1; round <= 2; round++) {
      expect(rounds[round].conversation).toEqual(conversation);
      expect.soft(rounds[round].input, "Only the new MCP tool result belongs in a continued conversation input").toEqual([
        { type: "function_call_output", call_id: `call_${round}`, output: "Synthetic evidence." }
      ]);
    }
    expect(stored.filter(item => item.role === "user"), "The user's turn must be appended only once").toHaveLength(1);
    expect(stored.filter(item => item.type === "function_call")).toHaveLength(2);
    expect(stored.filter(item => item.type === "function_call_output")).toHaveLength(2);
  }
});
