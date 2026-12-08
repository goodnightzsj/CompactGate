import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { classifyPrimaryRouteResult } from "../src/server/primary-failover-result.js";
import {
  captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse
} from "./helpers/server-test-utils.js";

it.each([
  [200, "upstream_stream_incomplete", "transient"],
  [200, "upstream_stream_error", "transient"],
  [200, "client_cancel", "client_cancel"],
  [200, "client_cancel_after_terminal", "client_cancel"],
  [200, "success", "success"],
  [200, null, "success"],
  [400, "upstream_http_error", "request_shape"],
  [401, "upstream_http_error", "auth"],
  [403, "upstream_http_error", "quota"],
  [429, "upstream_http_error", "rate_limit"]
] as const)("classifies HTTP %s with %s as %s", (status, streamOutcome, expected) => {
  expect(classifyPrimaryRouteResult({ status, errorSummary: null, streamOutcome })).toBe(expected);
});

it.each(["ordinary-incomplete", "search-incomplete", "search-mcp-error"] as const)(
  "separates model failure from MCP availability: %s", async (mode) => {
    const keys: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req));
      if (body.method) return writeJsonResponse(res, { error: "Synthetic MCP unavailable" }, 503);
      if (body.tools?.some((tool: { type?: string }) => tool.type === "web_search")) {
        return writeJsonResponse(res, {
          error: { type: "invalid_request_error", message: "web_search is not supported" }
        }, 400);
      }
      keys.push(String(req.headers.authorization));
      if (mode === "search-mcp-error") {
        return writeJsonResponse(res, {
          id: `resp_${keys.length}`, status: "completed", output: [{
            type: "function_call", call_id: "search_call", name: "compactgate_web_search",
            arguments: '{"query":"synthetic"}'
          }]
        });
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({
        type: "response.created", response: { id: `resp_${keys.length}`, status: "in_progress", output: [] }
      })}\n\n`);
    });
    const primary = {
      ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "fill_first",
      api_keys: ["a", "b"].map((id) => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true }))
    };
    const app = await startApp(upstream.url, undefined, {
      primary, primary_failover: { auto_schedule: true },
      profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary } }] } },
      web_search_fallback: {
        mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
        tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
      }
    });
    for (let index = 0; index < 12; index++) {
      const response = await postJson(app.url, "/v1/responses", {
        model: "synthetic", input: "Answer.", stream: true,
        ...(mode === "ordinary-incomplete" ? {} : { tools: [{ type: "web_search" }] })
      }, { "x-compactgate-session": "synthetic-failing-session" });
      const text = await response.text();
      const requestId = response.headers.get("x-compactgate-request-id") ??
        (JSON.parse(text) as { request_id: string }).request_id;
      await waitForLogEntry(app.url, (entry) => entry.request_id === requestId);
    }
    expect(keys).toEqual([
      ...Array(11).fill("Bearer synthetic-a"),
      mode === "search-mcp-error" ? "Bearer synthetic-a" : "Bearer synthetic-b"
    ]);
  }
);
