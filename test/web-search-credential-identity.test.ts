import { expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

type Json = Record<string, unknown>;

it.each((["codex", "claude"] as const).flatMap(client =>
  ["authorization", "x-api-key", "api-key", "anthropic-api-key", "x-anthropic-api-key", "x-goog-api-key", "cookie",
    "openai-project", "openai-organization", "chatgpt-account-id", "x-goog-user-project"].map(header => ({ client, header }))))(
  "isolates $client native search capability by forwarded credential $header", async ({ client, header }) => {
    const seen: Array<{ native: boolean; credential: string }> = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Json;
      const native = (body.tools as Json[]).some(tool => tool.type === (client === "codex" ? "web_search" : "web_search_20250305"));
      const credential = String(req.headers[header]);
      seen.push({ native, credential });
      if (native && credential === "synthetic-a") {
        writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
        return;
      }
      const text = native ? "NATIVE_ANSWER" : "FALLBACK_ANSWER";
      writeJsonResponse(res, client === "codex"
        ? { id: "resp_fixture", object: "response", status: "completed", output: [{ type: "message", role: "assistant",
            content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1 } }
        : { id: "msg_fixture", type: "message", role: "assistant", model: "synthetic-model",
            content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 } });
    });
    const app = await startApp(undefined, undefined, {
      primary: { base_url: upstream.url, api_key: "", api_key_env: "", upstream_protocol: "openai_responses" },
      claude: { primary: { base_url: upstream.url, api_key: "", api_key_env: "", upstream_protocol: "anthropic_messages" } },
      web_search_fallback: { mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
        tavily: { url: "", authorization_env: "", tool_name: "tavily_search" } }
    });
    const body = client === "codex"
      ? { model: "synthetic-model", input: "Search if needed.", tools: [{ type: "web_search" }] }
      : { model: "synthetic-model", max_tokens: 100, messages: [{ role: "user", content: "Search if needed." }],
          tools: [{ type: "web_search_20250305", name: "web_search" }] };
    const endpoint = client === "codex" ? "/v1/responses" : "/anthropic/v1/messages";
    const first = await postJson(app.url, endpoint, body, { [header]: "synthetic-a" });
    expect(first.status, await first.text()).toBe(200);
    await waitForLogEntry(app.url, row => row.request_id === first.headers.get("x-compactgate-request-id"));
    const second = await postJson(app.url, endpoint, body, { [header]: "synthetic-b" });
    expect(second.status).toBe(200);
    expect(await second.text(), JSON.stringify(seen)).toContain("NATIVE_ANSWER");
    expect(seen.at(-1)).toEqual({ native: true, credential: "synthetic-b" });
  }
);
