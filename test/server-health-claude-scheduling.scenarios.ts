import { describe, expect, it } from "vitest";
import type { HealthResponse, PublicConfig } from "../src/shared/types.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";
import {
  CLAUDE_HEADERS,
  postClaudeMessage,
  startCapturedClaudeUpstream
} from "./server-claude-core-helpers.js";

const JSON_HEADERS = { "content-type": "application/json" };

describe("health Claude scheduling snapshot", () => {
  it("reports the default route, scene fallbacks and an empty key pool by default", async () => {
    const app = await startApp();
    const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(body.claude_scheduling).toEqual({
      active_profile_id: null,
      active_profile_name: null,
      long_context_bytes: 0,
      scenes: ["default", "long_context", "background", "web_search", "thinking", "image"].map((scene) => ({
        scene,
        profile_id: null,
        profile_name: null,
        model: null,
        effective_profile_id: null,
        effective_profile_name: null
      })),
      profiles: [{
        profile_id: null,
        profile_name: null,
        active: true,
        key_strategy: "fill_first",
        rotation_opt_out: false,
        sticky_reserve_seconds: 0,
        keys: []
      }]
    });
  });

  it("records per-key health from a Claude request without leaking key values", async () => {
    const upstream = await startCapturedClaudeUpstream([], (_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid token" } }));
    });
    const app = await startApp(undefined, undefined, {
      claude: {
        long_context_bytes: 4096,
        primary: {
          base_url: upstream.url,
          api_key: "",
          api_key_env: "",
          api_keys: [
            { id: "k1", label: "主密钥", api_key: "sk-synthetic-1", enabled: true, priority: 10 },
            { id: "k2", label: "备用", api_key: "sk-synthetic-2", enabled: true, priority: 0 }
          ]
        }
      }
    });
    const response = await postClaudeMessage(app.url, "/anthropic/v1/messages", {
      model: "claude-synthetic",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }]
    }, { ...CLAUDE_HEADERS, "x-claude-code-session-id": "claude-health-session" });
    expect(response.status).toBe(401);
    await response.text();

    const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(body.claude_scheduling.long_context_bytes).toBe(4096);
    expect(body.claude_scheduling.profiles[0].keys.map((key) => ({
      key_id: key.key_id,
      key_label: key.key_label,
      priority: key.priority,
      state: key.state,
      failures: key.failures,
      auth_failures: key.auth_failures,
      quarantine_until: key.quarantine_until !== null,
      last_result_at: key.last_result_at !== null
    }))).toEqual([
      {
        key_id: "k1", key_label: "主密钥", priority: 10, state: "quarantined",
        failures: 1, auth_failures: 1, quarantine_until: true, last_result_at: true
      },
      {
        key_id: "k2", key_label: "备用", priority: 0, state: "healthy",
        failures: 0, auth_failures: 0, quarantine_until: false, last_result_at: false
      }
    ]);
    expect(JSON.stringify(body.claude_scheduling)).not.toContain("sk-synthetic");
  });

  it("reports saved Claude profiles and scene bindings", async () => {
    const app = await startApp();
    const save = await fetch(`${app.url}/api/config/profiles`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        scope: "claude",
        name: "Claude Main",
        config: {
          claude: {
            primary: {
              base_url: "http://127.0.0.1:9",
              api_key: "",
              api_key_env: "",
              api_keys: [{ id: "k1", label: "Main", api_key: "sk-synthetic", enabled: true }]
            }
          }
        }
      })
    });
    expect(save.status).toBe(200);
    const publicConfig = await save.json() as PublicConfig;
    const profileId = publicConfig.profile_scopes.claude.profiles[0].id;
    const apply = await fetch(`${app.url}/api/config/profiles/apply`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ scope: "claude", profile_id: profileId })
    });
    expect(apply.status).toBe(200);
    const patch = await fetch(`${app.url}/api/config`, {
      method: "PATCH",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        claude: { scene_map: { background: { profile_id: profileId, model: "haiku-model" } } }
      })
    });
    expect(patch.status).toBe(200);

    const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(body.claude_scheduling).toMatchObject({
      active_profile_id: profileId,
      active_profile_name: "Claude Main",
      profiles: [{
        profile_id: profileId,
        profile_name: "Claude Main",
        active: true,
        keys: [{ key_id: "k1", key_label: "Main", state: "healthy" }]
      }]
    });
    expect(body.claude_scheduling.scenes.find((scene) => scene.scene === "background")).toMatchObject({
      profile_id: profileId,
      profile_name: "Claude Main",
      model: "haiku-model",
      effective_profile_id: profileId,
      effective_profile_name: "Claude Main"
    });
    expect(JSON.stringify(body.claude_scheduling)).not.toContain("sk-synthetic");
  });
});
