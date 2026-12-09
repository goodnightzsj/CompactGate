import { expect, it } from "vitest";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

for (const stream of [false, true]) it.each([
  { args: '{"path":"README.md"}', valid: true },
  { args: '{"path":', valid: false },
  { args: '["README.md"]', valid: false }
])("validates final client function arguments after native search rejection (stream=" + stream + ", $args)", async ({ args, valid }) => {
  let rounds = 0;
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse(await captureBody(req));
    rounds++;
    if (body.tools?.some((tool: { type: string }) => tool.type === "web_search")) {
      writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
    } else writeJsonResponse(res, { id: "resp_synthetic", status: "completed", output: [
      { id: "fc_synthetic", type: "function_call", status: "completed", call_id: "call_synthetic", name: "read_file", arguments: args }
    ] });
  });
  const app = await startApp(upstream.url, undefined, { web_search_fallback: {
    mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
    tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
  } });
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", stream,
    input: "Read README.md, then search if needed.", tools: [
      { type: "web_search" }, { type: "function", name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } }
    ] });
  const body = await response.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(rounds).toBe(2);
  if (valid) {
    expect(response.status).toBe(200);
    const result = stream ? sseDataFrames(body).map(frame => JSON.parse(frame)).at(-1).response : JSON.parse(body);
    expect(result.output[0].arguments).toBe(args);
    expect(log.error_summary).toBeNull();
  } else {
    expect.soft(response.status).toBeGreaterThanOrEqual(400);
    expect.soft(log.error_summary).toBeTruthy();
    expect.soft(log.stream_outcome).not.toBe("success");
  }
});

for (const stream of [false, true]) it.each(["compactgate_web_search", "read_file"])(
  "rejects conflicting Anthropic %s inputs before search or client delivery (stream=" + stream + ")", async name => {
    let mcpRequests = 0;
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req));
      if (req.url === "/mcp") {
        mcpRequests++;
        writeJsonResponse(res, { jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "Unexpected MCP call" } });
        return;
      }
      const events = [
        { type: "message_start", message: { id: "msg_synthetic", type: "message", role: "assistant", content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_synthetic", name,
          input: { query: "initial", scope: "keep" } } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"replacement"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" } },
        { type: "message_stop" }
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" }, web_search_fallback: {
      mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
      tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
    } });
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", stream, input: "Search if needed.",
      tools: [{ type: "web_search" }, { type: "function", name: "read_file", parameters: { type: "object" } }] });
    expect(response.status).toBe(502);
    const error = await response.json();
    expect(error.error).toContain("invalid JSON tool input");
    expect(error.request_id).toEqual(expect.any(String));
    const log = await waitForLogEntry(app.url, row => row.request_id === error.request_id);
    expect(log.error_summary).toContain("invalid JSON tool input");
    expect(log.stream_outcome).not.toBe("success");
    expect(mcpRequests).toBe(0);
  }
);
