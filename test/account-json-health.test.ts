import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const keys = ["a", "b"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true }));

it.each([false, true].flatMap(search => ["codex", "claude"].flatMap(client => [200, 503, 400, 422, 429, 401].flatMap(status =>
  ["invalid_api_key", "insufficient_quota", "authentication_error"].map(code => ({ client, status, code, search }))))))
  ("classifies explicit JSON account evidence with status precedence: $client/$status/$code/search=$search", async ({ client, status, code, search }) => {
    const used: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureBody(req)).toString());
      if (search && body.tools?.some((tool: { type?: string }) => tool.type?.startsWith("web_search"))) {
        return writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
      }
      used.push(String(client === "claude" ? req.headers["x-api-key"] : req.headers.authorization));
      if (used.length === 1) return writeJsonResponse(res, {
        type: "error", error: { type: code === "authentication_error" ? code : "invalid_request_error",
          ...(code === "authentication_error" ? {} : { code }), message: "Credential was revoked." }
      }, status);
      writeJsonResponse(res, client === "claude" ? {
        type: "message", id: "msg_ok", role: "assistant", model: "synthetic", stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }], usage: { input_tokens: 2, output_tokens: 1 }
      } : { id: "resp_ok", status: "completed", output: [] });
    });
    const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", api_keys: keys };
    const config = client === "codex" ? {
      primary, primary_failover: { auto_schedule: true },
      profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary } }] } }
    } : { claude: { primary: { ...primary, upstream_protocol: "anthropic_messages" } } };
    const app = await startApp(upstream.url, undefined, { ...config, ...(search ? { web_search_fallback: {
      mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
      tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
    } } : {}) });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await postJson(app.url, client === "codex" ? "/v1/responses" : "/anthropic/v1/messages",
        { ...(client === "codex" ? { model: "synthetic", input: "Continue" }
          : { model: "synthetic", max_tokens: 10, messages: [{ role: "user", content: "Continue" }] }),
          ...(search ? { tools: [{ type: client === "codex" ? "web_search" : "web_search_20250305", name: "web_search" }] } : {}) },
        { "x-compactgate-session": "json-account", "x-claude-code-session-id": "json-account" });
      await response.text();
      const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
      if (attempt === 0) expect(log.error_summary).toContain("Credential was revoked");
    }
    const prefix = client === "claude" ? "" : "Bearer ";
    expect(used).toEqual([`${prefix}synthetic-a`, `${prefix}synthetic-${status === 400 || status === 422 ? "a" : "b"}`]);
  });

it("ignores account words and codes in successful JSON metadata", async () => {
  const used: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    used.push(String(req.headers["x-api-key"]));
    writeJsonResponse(res, { type: "message", id: "msg_ok", role: "assistant", model: "synthetic", stop_reason: "end_turn",
      content: [{ type: "text", text: "An invalid_api_key error means the credential was revoked." }],
      metadata: { error: { type: "authentication_error", message: "Credential was revoked." } },
      usage: { input_tokens: 2, output_tokens: 1 } });
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url,
    api_key: "", api_key_env: "", api_keys: keys, upstream_protocol: "anthropic_messages" } } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await postJson(app.url, "/anthropic/v1/messages", {
      model: "synthetic", max_tokens: 10, messages: [{ role: "user", content: "Continue" }]
    }, { "x-claude-code-session-id": "metadata-account" });
    expect(response.status).toBe(200);
    await response.text();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.error_summary).toBeNull();
  }
  expect(used).toEqual(["synthetic-a", "synthetic-a"]);
});
