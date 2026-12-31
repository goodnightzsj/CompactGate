import { describe, expect, it } from "vitest";
import { fetchJson, startApp, startClaudeUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const JSON_HEADERS = { "content-type": "application/json" };

async function startCategorizedUpstream() {
  const upstream = await startClaudeUpstream((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.includes("/models")) {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ object: "list", data: [] }));
        return;
      }
      let model = "";
      try { model = JSON.parse(body).model ?? ""; } catch { /* empty body */ }
      if (model === "limit-model") {
        res.writeHead(429, { ...JSON_HEADERS, "retry-after": "1" });
        res.end(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }));
        return;
      }
      if (model === "auth-model" || model === "claude-auth") {
        res.writeHead(401, JSON_HEADERS);
        res.end(JSON.stringify({ error: { message: "invalid api key", code: "invalid_api_key" } }));
        return;
      }
      if (model === "shape-model") {
        res.writeHead(422, JSON_HEADERS);
        res.end(JSON.stringify({ error: { message: "invalid request body", type: "invalid_request_error" } }));
        return;
      }
      if (model === "claude-missing") {
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ error: { message: "Not found" } }));
        return;
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(req.url?.includes("messages")
        ? { id: "msg_synthetic", type: "message", role: "assistant", model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }
        : { id: "resp_synthetic", object: "response", status: "completed", model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
    });
  });
  return upstream;
}

function postResponses(url: string, model: string) {
  return fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ model, input: "hi" })
  });
}

function postClaude(url: string, model: string) {
  return fetch(`${url}/anthropic/v1/messages`, {
    method: "POST",
    headers: { ...JSON_HEADERS, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] })
  });
}

describe("request result category persistence", () => {
  it("classifies primary results, filters logs by category and rejects unknown categories", async () => {
    const upstream = await startCategorizedUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: {
        api_key: "synthetic-key",
        api_key_env: "",
        model_access: { mode: "allowlist", models: ["ok-model", "shape-model", "limit-model", "auth-model"] }
      }
    });

    expect((await postResponses(app.url, "ok-model")).status).toBe(200);
    expect((await postResponses(app.url, "denied-model")).status).toBe(400);
    expect((await postResponses(app.url, "shape-model")).status).toBe(422);
    expect((await postResponses(app.url, "limit-model")).status).toBe(429);

    const ok = await waitForLogEntry(app.url, (entry) => entry.target_model === "ok-model" && entry.status === 200);
    expect(ok.result_category).toBe("success");
    const denied = await waitForLogEntry(app.url, (entry) => entry.status === 400 && (entry.error_summary ?? "").includes("not allowed"));
    expect(denied.result_category).toBe("model_incompatible");
    const shape = await waitForLogEntry(app.url, (entry) => entry.status === 422 && entry.target_model === "shape-model");
    expect(shape.result_category).toBe("request_shape");
    const limited = await waitForLogEntry(app.url, (entry) => entry.status === 429 && entry.target_model === "limit-model");
    expect(limited.result_category).toBe("rate_limit");

    const { body: filtered } = await fetchJson<{ logs: Array<{ request_id: string; result_category: string }> }>(
      `${app.url}/api/logs/recent?limit=20&result_category=rate_limit`, "GET"
    );
    expect(filtered.logs.map((entry) => entry.request_id)).toEqual([limited.request_id]);
    const { body: deniedOnly } = await fetchJson<{ logs: Array<{ request_id: string }> }>(
      `${app.url}/api/logs/recent?limit=20&result_category=model_incompatible`, "GET"
    );
    expect(deniedOnly.logs.map((entry) => entry.request_id)).toEqual([denied.request_id]);

    const { response: invalidResponse, body: invalid } = await fetchJson<{ error: string }>(
      `${app.url}/api/logs/recent?result_category=bogus`, "GET"
    );
    expect(invalidResponse.status).toBe(400);
    expect(invalid.error).toBe("Log result_category must be a known result category or empty.");
  });

  it("classifies authentication failures and Claude request-shape verdicts", async () => {
    const upstream = await startCategorizedUpstream();
    const openai = await startApp(`${upstream.url}/v1`, undefined, {
      primary: { api_key: "synthetic-key", api_key_env: "" }
    });
    expect((await postResponses(openai.url, "auth-model")).status).toBe(401);
    const authLog = await waitForLogEntry(openai.url, (entry) => entry.status === 401);
    expect(authLog.result_category).toBe("auth");

    const claude = await startApp(upstream.url, undefined, {
      claude: { primary: { base_url: upstream.url, api_key: "synthetic-claude", api_key_env: "" } }
    });
    expect((await postClaude(claude.url, "claude-missing")).status).toBe(404);
    const missingLog = await waitForLogEntry(claude.url, (entry) => entry.route === "claude" && entry.status === 404);
    expect(missingLog.result_category).toBe("request_shape");
    expect((await postClaude(claude.url, "claude-auth")).status).toBe(401);
    const claudeAuth = await waitForLogEntry(claude.url, (entry) => entry.route === "claude" && entry.status === 401);
    expect(claudeAuth.result_category).toBe("auth");
  });
});
