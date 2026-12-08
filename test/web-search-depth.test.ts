import { expect, it } from "vitest";
import { captureBody, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

for (const protocol of ["openai_responses", "anthropic_messages"] as const) {
  for (const fallback of [false, true]) it.each([10, 3000])(
    `${protocol} preserves valid tool schema data at depth %s (fallback=${fallback})`, async depth => {
      const sent: string[] = [];
      const upstream = await startUpstream(async (req, res) => {
        const raw = await captureBody(req);
        const body = JSON.parse(raw);
        sent.push(raw);
        if (fallback && body.tools.some((tool: { type?: string }) => tool.type?.startsWith("web_search"))) {
          writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
          return;
        }
        writeJsonResponse(res, protocol === "openai_responses"
          ? { id: "resp_fixture", status: "completed", output: [{ type: "message", role: "assistant",
              content: [{ type: "output_text", text: "OK", annotations: [] }] }] }
          : { id: "msg_fixture", type: "message", role: "assistant", model: "fixture", stop_reason: "end_turn",
              content: [{ type: "text", text: "OK" }], usage: { input_tokens: 1, output_tokens: 1 } });
      });
      const app = await startApp(upstream.url, upstream.url, {
        claude: { base_url: upstream.url, api_key: "synthetic-key", upstream_protocol: protocol },
        web_search_fallback: { mysearch: { url: upstream.url + "/mcp", authorization_env: "", tool_name: "search" },
          tavily: { url: "", authorization_env: "", tool_name: "tavily_search" } }
      });
      const nested = '{"nested":'.repeat(depth) + '9007199254740993' + '}'.repeat(depth);
      const schema = '{"type":"object","properties":{"tree":{"enum":[' + nested + ']}}}';
      const tools = protocol === "openai_responses"
        ? `{"type":"web_search"},{"type":"function","name":"lookup","parameters":${schema}}`
        : `{"type":"web_search_20250305","name":"web_search"},{"name":"lookup","input_schema":${schema}}`;
      const input = protocol === "openai_responses" ? '"input":"hello"'
        : '"max_tokens":64,"messages":[{"role":"user","content":"hello"}]';
      const response = await fetch(app.url + (protocol === "openai_responses" ? "/v1/responses" : "/anthropic/v1/messages"), {
        method: "POST", headers: { "content-type": "application/json" }, body: `{"model":"fixture",${input},"tools":[${tools}]}`
      });
      const text = await response.text();
      expect.soft(response.status, text).toBe(200);
      expect(sent).toHaveLength(fallback ? 2 : 1);
      for (const raw of sent) expect(raw).toContain(nested);
    });
}
