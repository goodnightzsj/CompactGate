import { expect, it } from "vitest";
import { captureBody, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

for (const literal of ["9007199254740991", "9007199254740993"]) {
  for (const fallback of [false, true]) it.each([false, true])(
    `preserves a returned Messages client tool input ${literal}, fallback=${fallback}, stream=%s`, async stream => {
      let calls = 0;
      const upstream = await startUpstream(async (req, res) => {
        const request = JSON.parse(await captureBody(req));
        calls++;
        if (fallback && request.tools.some((tool: { type?: string }) => tool.type?.startsWith("web_search"))) {
          writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
          return;
        }
        const message = `{"id":"msg_synthetic","type":"message","role":"assistant","model":"synthetic","stop_reason":"tool_use","usage":{"input_tokens":3,"output_tokens":4},"content":[{"type":"tool_use","id":"call_synthetic","name":"lookup_record","input":{"id":${literal}}}]}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(message);
      });
      const app = await startApp(upstream.url, upstream.url, {
        claude: { base_url: upstream.url, api_key: "synthetic-key", upstream_protocol: "anthropic_messages" },
        web_search_fallback: {
          mysearch: { url: upstream.url + "/mcp", authorization_env: "", tool_name: "search" },
          tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
        }
      });
      const response = await fetch(app.url + "/anthropic/v1/messages", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "synthetic", stream, max_tokens: 1024,
          messages: [{ role: "user", content: "Look up this record." }],
          tools: [{ type: "web_search_20250305", name: "web_search" },
            { name: "lookup_record", input_schema: { type: "object", properties: { id: { type: "integer" } } } }]
        })
      });
      const wire = await response.text();
      expect(response.status, wire).toBe(200);
      expect(calls).toBe(fallback ? 2 : 1);
      expect(wire).toContain(literal);
    });
}
