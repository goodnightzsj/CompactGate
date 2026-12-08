import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["codex", "claude"].flatMap(client => ["native", "chat", "other"].flatMap(wire =>
  ["empty-id", "invalid-query", "invalid-response", "client-filter", "mcp-error"].map(mode => ({ client, wire, mode })))))(
  "counts invalid search model output but not MCP or client failures: $client $wire $mode", async ({ client, wire, mode }) => {
    const protocol = wire === "chat" ? "openai_chat" : (client === "claude") === (wire === "native")
      ? "anthropic_messages" : "openai_responses";
    const keys: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req));
      if (body.method) return writeJsonResponse(res, { error: "Synthetic MCP unavailable" }, 503);
      const native = body.tools?.some((tool: { type?: string }) => tool.type?.startsWith("web_search"));
      if (native) return writeJsonResponse(res, {
        error: { type: "invalid_request_error", message: "web_search is not supported" }
      }, 400);
      keys.push(String(protocol === "anthropic_messages" ? req.headers["x-api-key"] : req.headers.authorization));
      if (mode === "invalid-response") return writeJsonResponse(res, {});
      const id = mode === "empty-id" ? "" : "search_call";
      const query = mode === "invalid-query" ? "" : "synthetic";
      writeJsonResponse(res, protocol === "anthropic_messages" ? {
        id: `msg_${keys.length}`, type: "message", role: "assistant", model: "synthetic", stop_reason: "tool_use",
        content: [{ type: "tool_use", id, name: "compactgate_web_search", input: { query } }],
        usage: { input_tokens: 1, output_tokens: 1 }
      } : protocol === "openai_chat" ? {
        id: `chat_${keys.length}`, model: "synthetic", choices: [{ index: 0, finish_reason: "tool_calls", message: {
          role: "assistant", content: null, tool_calls: [{ type: "function", id,
            function: { name: "compactgate_web_search", arguments: JSON.stringify({ query }) } }]
        } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      } : {
        id: `resp_${keys.length}`, status: "completed", output: [{
          type: "function_call", call_id: id, name: "compactgate_web_search", arguments: JSON.stringify({ query })
        }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
      });
    });
    const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, upstream_protocol: protocol, api_key: "", api_key_env: "", key_strategy: "fill_first",
      api_keys: ["a", "b"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
    const app = await startApp(undefined, undefined, {
      ...(client === "codex" ? {
        primary, primary_failover: { auto_schedule: true },
        profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary } }] } }
      } : { claude: { primary } }),
      web_search_fallback: {
        mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
        tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
      }
    });
    const count = client === "codex" ? 12 : 5;
    const filters = mode === "client-filter" ? { allowed_domains: "invalid-client-filter" } : {};
    for (let index = 0; index < count; index++) {
      const response = await postJson(app.url, client === "codex" ? "/v1/responses" : "/anthropic/v1/messages", {
        model: "synthetic", stream: false,
        ...(client === "codex" ? { input: "Answer.", tools: [{ type: "web_search", ...filters }] }
          : { messages: [{ role: "user", content: "Answer." }], max_tokens: 10, tools: [{ type: "web_search_20250305", name: "web_search", ...filters }] })
      }, { "x-compactgate-session": "synthetic-search-health" });
      const text = await response.text();
      const requestId = response.headers.get("x-compactgate-request-id") ?? JSON.parse(text).request_id;
      await waitForLogEntry(app.url, row => row.request_id === requestId);
    }
    const prefix = protocol === "anthropic_messages" ? "" : "Bearer ";
    const limit = client === "codex" ? 11 : 3;
    expect(keys).toEqual(Array.from({ length: count }, (_, index) => `${prefix}synthetic-${["mcp-error", "client-filter"].includes(mode) || index < limit ? "a" : "b"}`));
  }
);
