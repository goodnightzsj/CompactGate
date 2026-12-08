import { expect, it } from "vitest";
import { captureBody, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([
  { rejectNative: false, literal: "9007199254740993", stream: false },
  { rejectNative: true, literal: "9007199254740991", stream: false },
  { rejectNative: true, literal: "9007199254740993", stream: false },
  { rejectNative: true, literal: "9007199254740993", stream: true }
])("preserves a client function schema through search fallback: $rejectNative / $literal / $stream", async ({ rejectNative, literal, stream }) => {
  const requests: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const raw = await captureBody(req);
    requests.push(raw);
    const body = JSON.parse(raw);
    if (rejectNative && body.tools.some((tool: { type: string }) => tool.type === "web_search")) {
      writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
      return;
    }
    writeJsonResponse(res, { id: "resp_synthetic", status: "completed", output: [
      { id: "fc_synthetic", type: "function_call", status: "completed", call_id: "call_synthetic", name: "lookup_record", arguments: `{"id":${literal}}` }
    ] });
  });
  const app = await startApp(upstream.url, undefined, { web_search_fallback: {
    mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
    tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
  } });
  const response = await fetch(`${app.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" },
    body: `{"model":"synthetic","stream":${stream},"input":"Look up this record; search only if needed.","tools":[{"type":"web_search"},{"type":"function","name":"lookup_record","parameters":{"type":"object","properties":{"id":{"type":"integer","enum":[${literal}]}},"required":["id"],"additionalProperties":false}}]}` });
  expect(response.status, await response.text()).toBe(200);
  expect(requests).toHaveLength(rejectNative ? 2 : 1);
  for (const raw of requests) expect.soft(raw).toContain(`"enum":[${literal}]`);
});

for (const protocol of ["openai_responses", "anthropic_messages"] as const) {
  for (const maxSearches of [1, 2]) it.each([false, true])(
    `preserves numeric schemas through ${maxSearches} search rounds and tool removal on ${protocol} (stream=%s)`, async stream => {
      let searches = 0;
      const mcp = await startUpstream(async (req, res) => {
        if (req.method === "GET") { res.writeHead(405).end(); return; }
        if (req.method === "DELETE") { res.writeHead(200).end(); return; }
        const message = JSON.parse(await captureBody(req));
        if (message.id === undefined) { res.writeHead(202).end(); return; }
        const result = message.method === "initialize"
          ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
              serverInfo: { name: "synthetic-search", version: "1" } }
          : message.method === "tools/list"
            ? { tools: [{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] }
            : (searches++, { content: [{ type: "text", text: "Synthetic evidence." }] });
        writeJsonResponse(res, { jsonrpc: "2.0", id: message.id, result });
      });
      const requests: string[] = [];
      let rounds = 0;
      const upstream = await startUpstream(async (req, res) => {
        const raw = await captureBody(req);
        requests.push(raw);
        const body = JSON.parse(raw);
        if (body.tools.some((tool: { type?: string }) => tool.type?.startsWith("web_search"))) {
          writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
          return;
        }
        const search = ++rounds <= maxSearches;
        const callId = `call_${rounds}`;
        writeJsonResponse(res, protocol === "openai_responses"
          ? { id: `resp_${rounds}`, status: "completed", output: search
              ? [{ type: "function_call", id: `fc_${rounds}`, call_id: callId, name: "compactgate_web_search", arguments: '{"query":"synthetic evidence"}' }]
              : [{ type: "message", id: "msg_answer", role: "assistant", content: [{ type: "output_text", text: "DONE", annotations: [] }] }] }
          : { id: `msg_${rounds}`, type: "message", role: "assistant", model: body.model, stop_reason: search ? "tool_use" : "end_turn",
              usage: { input_tokens: 2, output_tokens: 3 }, content: search
                ? [{ type: "tool_use", id: callId, name: "compactgate_web_search", input: { query: "synthetic evidence" } }]
                : [{ type: "text", text: "DONE" }] });
      });
      const app = await startApp(upstream.url, upstream.url, {
        claude: { base_url: upstream.url, api_key: "synthetic-model-key", upstream_protocol: protocol },
        web_search_fallback: {
          mysearch: { url: mcp.url, authorization_env: "", tool_name: "search" },
          tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
        }
      });
      const values = "[9007199254740993,0.1234567890123456789,1e400,1e-400,-0]";
      const schema = '{"type":"object","properties":{"id":{"enum":' + values + '}}}';
      const tools = protocol === "openai_responses"
        ? `{"type":"web_search","max_uses":${maxSearches}},{"type":"function","name":"lookup_record","parameters":${schema}},{"type":"function","name":"other_record","parameters":{"enum":[9007199254740992]}}`
        : `{"type":"web_search_20250305","name":"web_search","max_uses":${maxSearches}},{"name":"lookup_record","input_schema":${schema}},{"name":"other_record","input_schema":{"enum":[9007199254740992]}}`;
      const input = protocol === "openai_responses" ? '"input":"Search."' : '"max_tokens":1024,"messages":[{"role":"user","content":"Search."}]';
      const reply = await fetch(app.url + (protocol === "openai_responses" ? "/v1/responses" : "/anthropic/v1/messages"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: `{"model":"synthetic","stream":${stream},${input},"tools":[${tools}]}`
      });
      const text = await reply.text();
      expect(reply.status, text).toBe(200);
      expect(text).toContain("DONE");
      expect(searches).toBe(maxSearches);
      expect(requests).toHaveLength(maxSearches + 2);
      for (const raw of requests) {
        expect.soft(raw).toContain('"enum":' + values);
        expect.soft(raw).toContain('"enum":[9007199254740992]');
      }
      expect(JSON.parse(requests.at(-1)!).tools.map((tool: { name: string }) => tool.name)).toEqual(["lookup_record", "other_record"]);
    });
}
