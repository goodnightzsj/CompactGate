import { describe, expect, it } from "vitest";
import type { PublicConfig } from "../src/shared/types.js";
import { fetchJson, startApp, startClaudeUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const JSON_HEADERS = { "content-type": "application/json" };

async function startCountingOpenAiUpstream() {
  const state = { requests: 0, lastModel: null as string | null, lastPath: "" };
  const upstream = await startClaudeUpstream((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.includes("/models")) {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          object: "list",
          data: [
            { id: "gpt-allowed", object: "model" },
            { id: "gpt-denied", object: "model" }
          ]
        }));
        return;
      }
      state.requests += 1;
      state.lastPath = req.url ?? "";
      try {
        state.lastModel = JSON.parse(body).model ?? null;
      } catch {
        state.lastModel = null;
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({
        id: "resp_synthetic",
        object: "response",
        status: "completed",
        model: state.lastModel,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
      }));
    });
  });
  return { upstream, state };
}

async function startCountingClaudeUpstream() {
  const state = { requests: 0, lastModel: null as string | null };
  const upstream = await startClaudeUpstream((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      state.requests += 1;
      try {
        state.lastModel = JSON.parse(body).model ?? null;
      } catch {
        state.lastModel = null;
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({
        id: "msg_synthetic",
        type: "message",
        role: "assistant",
        model: state.lastModel,
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 }
      }));
    });
  });
  return { upstream, state };
}

function postResponses(url: string, model: string) {
  return fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ model, input: "hi" })
  });
}

function postClaude(url: string, model: string, headers: Record<string, string> = {}) {
  return fetch(`${url}/anthropic/v1/messages`, {
    method: "POST",
    headers: {
      ...JSON_HEADERS,
      "anthropic-version": "2023-06-01",
      ...headers
    },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] })
  });
}

describe("model access policy enforcement", () => {
  it("refuses excluded OpenAI models locally with model_not_available and never calls upstream", async () => {
    const { upstream, state } = await startCountingOpenAiUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: {
        api_key: "synthetic-key",
        api_key_env: "",
        model_access: { mode: "allowlist", models: ["gpt-allowed"] }
      }
    });

    const denied = await postResponses(app.url, "gpt-denied");
    expect(denied.status).toBe(400);
    const deniedBody = await denied.json() as { error: { type: string; code: string; message: string } };
    expect(deniedBody.error.type).toBe("invalid_request_error");
    expect(deniedBody.error.code).toBe("model_not_available");
    expect(deniedBody.error.message).toContain('Model "gpt-denied" is not allowed by primary.model_access');
    expect(state.requests).toBe(0);

    const allowed = await postResponses(app.url, "gpt-allowed");
    expect(allowed.status).toBe(200);
    expect(state.requests).toBe(1);
    expect(state.lastModel).toBe("gpt-allowed");

    // The denial is logged as a local 400 without an upstream attempt.
    const deniedLog = await waitForLogEntry(app.url, (entry) => entry.status === 400);
    expect(deniedLog.error_summary).toContain("is not allowed by primary.model_access");
    const allowedLog = await waitForLogEntry(app.url, (entry) => entry.status === 200);
    expect(allowedLog.target_model).toBe("gpt-allowed");
  });

  it("reports the policy denial in route preview and filters the model catalogue", async () => {
    const { upstream } = await startCountingOpenAiUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: {
        api_key: "synthetic-key",
        api_key_env: "",
        model_access: { mode: "allowlist", models: ["gpt-allowed"] }
      }
    });

    const { body: deniedPreview } = await fetchJson<Record<string, unknown>>(`${app.url}/api/test-route`, "POST", {
      method: "POST",
      path: "/v1/responses",
      body: { model: "gpt-denied", input: "hi" }
    });
    expect(deniedPreview.model_access_error).toContain("gpt-denied");
    expect(deniedPreview.model_access_error).toContain("primary.model_access");

    const { body: allowedPreview } = await fetchJson<Record<string, unknown>>(`${app.url}/api/test-route`, "POST", {
      method: "POST",
      path: "/v1/responses",
      body: { model: "gpt-allowed", input: "hi" }
    });
    expect(allowedPreview.model_access_error).toBeUndefined();

    const { body: models } = await fetchJson<{ models: string[]; error: string | null }>(
      `${app.url}/api/openai/models`,
      "GET"
    );
    expect(models.error).toBeNull();
    expect(models.models).toEqual(["gpt-allowed"]);
  });

  it("enforces a split compact route policy with the mapped compact model", async () => {
    const { upstream, state } = await startCountingOpenAiUpstream();
    const app = await startApp(`${upstream.url}/v1`, `${upstream.url}/v1`, {
      primary: { api_key: "synthetic-key", api_key_env: "" },
      compact: {
        api_key: "synthetic-key",
        api_key_env: "",
        model_mode: "custom",
        model_override: "compact-target",
        model_access: { mode: "denylist", models: ["compact-target"] }
      }
    });
    const denied = await fetch(`${app.url}/v1/responses/compact`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "any-model", input: "hi" })
    });
    expect(denied.status).toBe(400);
    const body = await denied.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("model_not_available");
    expect(body.error.message).toContain("compact.model_access");
    expect(state.requests).toBe(0);
  });

  it("routes OpenAI primary and compact requests through per-key model overrides", async () => {
    const { upstream, state } = await startCountingOpenAiUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: {
        api_key: "",
        api_key_env: "",
        api_keys: [
          { id: "k1", label: "alpha", api_key: "synthetic-1", enabled: true, priority: 0, model_override: "gpt-key-alpha", model_access: { mode: "allowlist", models: ["gpt-key-alpha"] } },
          { id: "k2", label: "beta", api_key: "synthetic-2", enabled: true, priority: 0, model_override: "gpt-key-beta", model_access: { mode: "allowlist", models: ["gpt-key-beta"] } }
        ]
      },
      compact: { upstream_mode: "primary", model_mode: "linked" }
    });

    const { body: preview } = await fetchJson<Record<string, unknown>>(`${app.url}/api/test-route`, "POST", {
      method: "POST",
      path: "/v1/responses",
      body: { model: "gpt-request", input: "hi" }
    });
    expect(preview.target_model).toBe("gpt-key-alpha");
    expect(preview.model_access_error).toBeUndefined();

    const response = await postResponses(app.url, "gpt-request");
    expect(response.status).toBe(200);
    expect(state.lastModel).toBe("gpt-key-alpha");

    const compact = await fetch(`${app.url}/v1/responses/compact`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "gpt-request", input: "hi" })
    });
    expect(compact.status).toBe(200);
    expect(state.lastModel).toBe("gpt-key-alpha");

    const splitApp = await startApp(`${upstream.url}/v1`, `${upstream.url}/v1`, {
      primary: { api_key: "synthetic-key", api_key_env: "" },
      compact: {
        api_key: "",
        api_key_env: "",
        upstream_mode: "split",
        api_keys: [{ id: "ck", label: "compact-key", api_key: "synthetic-c", enabled: true, model_override: "gpt-compact-key" }]
      }
    });
    const split = await fetch(`${splitApp.url}/v1/responses/compact`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "gpt-request", input: "hi" })
    });
    expect(split.status).toBe(200);
    expect(state.lastModel).toBe("gpt-compact-key");

    const deniedApp = await startApp(`${upstream.url}/v1`, undefined, {
      primary: {
        api_key: "",
        api_key_env: "",
        api_keys: [{
          id: "k1", label: "alpha", api_key: "synthetic-1", enabled: true,
          model_override: "gpt-key-alpha",
          model_access: { mode: "allowlist", models: ["gpt-other"] }
        }]
      }
    });
    const before = state.requests;
    const denied = await postResponses(deniedApp.url, "gpt-request");
    expect(denied.status).toBe(400);
    const deniedBody = await denied.json() as { error: { code: string; message: string } };
    expect(deniedBody.error.code).toBe("model_not_available");
    expect(deniedBody.error.message).toContain('Model "gpt-key-alpha" is not allowed');
    expect(deniedBody.error.message).toContain("primary.api_keys[alpha].model_access");
    expect(state.requests).toBe(before);

    const { body: config } = await fetchJson<PublicConfig>(`${app.url}/api/config`, "GET");
    expect(config.primary.api_keys?.[0].model_override).toBe("gpt-key-alpha");
  });

  it("applies per-key model overrides to Claude requests and preview", async () => {
    const { upstream, state } = await startCountingClaudeUpstream();
    const app = await startApp(undefined, undefined, {
      claude: {
        primary: {
          base_url: upstream.url,
          api_key: "",
          api_key_env: "",
          api_keys: [
            { id: "k1", label: "alpha", api_key: "synthetic-1", enabled: true, model_override: "claude-key-alpha", model_access: { mode: "allowlist", models: ["claude-key-alpha"] } },
            { id: "k2", label: "beta", api_key: "synthetic-2", enabled: true, model_override: "claude-key-beta", model_access: { mode: "allowlist", models: ["claude-key-beta"] } }
          ]
        }
      }
    });

    const { body: preview } = await fetchJson<Record<string, unknown>>(`${app.url}/api/test-route`, "POST", {
      method: "POST",
      path: "/anthropic/v1/messages",
      body: { model: "claude-request", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }
    });
    expect(preview.key_label).toBe("alpha");
    expect(preview.target_model).toBe("claude-key-alpha");
    expect(preview.body_rewritten).toBe(true);
    expect(preview.model_access_error).toBeUndefined();

    const ok = await postClaude(app.url, "claude-request");
    expect(ok.status).toBe(200);
    expect(state.lastModel).toBe("claude-key-alpha");

    const deniedApp = await startApp(undefined, undefined, {
      claude: {
        primary: {
          base_url: upstream.url,
          api_key: "",
          api_key_env: "",
          api_keys: [{
            id: "k1", label: "alpha", api_key: "synthetic-1", enabled: true,
            model_override: "claude-key-alpha",
            model_access: { mode: "allowlist", models: ["claude-other"] }
          }]
        }
      }
    });
    const before = state.requests;
    const denied = await postClaude(deniedApp.url, "claude-request");
    expect(denied.status).toBe(400);
    const deniedBody = await denied.json() as { error: { type: string; code: string; message: string } };
    expect(deniedBody.error.type).toBe("invalid_request_error");
    expect(deniedBody.error.code).toBe("model_not_available");
    expect(deniedBody.error.message).toContain('Model "claude-key-alpha" is not allowed');
    expect(deniedBody.error.message).toContain("claude.primary.api_keys[alpha].model_access");
    expect(state.requests).toBe(before);

    const { body: deniedPreview } = await fetchJson<Record<string, unknown>>(`${deniedApp.url}/api/test-route`, "POST", {
      method: "POST",
      path: "/anthropic/v1/messages",
      body: { model: "claude-request", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }
    });
    expect(deniedPreview.key_selection_reason).toBe("model_not_available");
    expect(deniedPreview.model_access_error).toContain("claude-key-alpha");

    const { body: config } = await fetchJson<PublicConfig>(`${app.url}/api/config`, "GET");
    expect(config.claude.primary.api_keys?.[0].model_override).toBe("claude-key-alpha");
  });

  it("applies route and per-key policies to Claude requests and pooled keys", async () => {
    const { upstream, state } = await startCountingClaudeUpstream();
    const app = await startApp(undefined, undefined, {
      claude: {
        primary: {
          base_url: upstream.url,
          api_key: "",
          api_key_env: "",
          api_keys: [
            { id: "k1", label: "alpha", api_key: "synthetic-1", enabled: true, model_access: { mode: "allowlist", models: ["claude-allowed"] } },
            { id: "k2", label: "beta", api_key: "synthetic-2", enabled: true, model_access: { mode: "allowlist", models: ["claude-b"] } }
          ]
        }
      }
    });

    const denied = await postClaude(app.url, "claude-denied");
    expect(denied.status).toBe(400);
    const deniedBody = await denied.json() as { error: { type: string; code: string; message: string } };
    expect(deniedBody.error.type).toBe("invalid_request_error");
    expect(deniedBody.error.code).toBe("model_not_available");
    expect(deniedBody.error.message).toContain('Model "claude-denied" is not allowed');
    expect(state.requests).toBe(0);

    const allowed = await postClaude(app.url, "claude-allowed");
    expect(allowed.status).toBe(200);
    expect(state.requests).toBe(1);
    expect(state.lastModel).toBe("claude-allowed");

    const beta = await postClaude(app.url, "claude-b");
    expect(beta.status).toBe(200);
    expect(state.lastModel).toBe("claude-b");

    const { body: preview } = await fetchJson<Record<string, unknown>>(`${app.url}/api/test-route`, "POST", {
      method: "POST",
      path: "/anthropic/v1/messages",
      body: { model: "claude-denied", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }
    });
    expect(preview.key_selection_reason).toBe("model_not_available");
    expect(preview.model_access_error).toContain("claude-denied");

    // The public config exposes the policy without leaking credentials.
    const { body: config } = await fetchJson<PublicConfig>(`${app.url}/api/config`, "GET");
    expect(config.claude.primary.api_keys?.[0].model_access).toEqual({ mode: "allowlist", models: ["claude-allowed"] });
  });
});
