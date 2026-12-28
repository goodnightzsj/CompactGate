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

  it("resets one key's health or sticky pins only after confirmation", async () => {
    const upstream = await startCapturedClaudeUpstream([], (req, res) => {
      const key = req.headers["anthropic-api-key"] ?? req.headers["x-api-key"];
      if (key === "sk-synthetic-1") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_synthetic", type: "message", role: "assistant", model: "claude-synthetic",
        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 }
      }));
    });
    const app = await startApp(undefined, undefined, {
      claude: {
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
    const send = (session: string) => postClaudeMessage(app.url, "/anthropic/v1/messages", {
      model: "claude-synthetic",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }]
    }, { ...CLAUDE_HEADERS, "x-claude-code-session-id": session });
    const failed = await send("reset-session-1");
    expect(failed.status).toBe(401);
    await failed.text();
    const succeeded = await send("reset-session-1");
    expect(succeeded.status).toBe(200);
    await succeeded.text();

    const { body: before } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(before.claude_scheduling.profiles[0].keys[0]).toMatchObject({
      key_id: "k1",
      state: "quarantined",
      failures: 1,
      auth_failures: 1,
      sticky_sessions: 0
    });
    expect(before.claude_scheduling.profiles[0].keys[1]).toMatchObject({
      key_id: "k2",
      state: "healthy",
      successes: 1,
      sticky_sessions: 1
    });

    const post = (body: unknown) => fetch(`${app.url}/api/claude-scheduling/reset`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(body)
    });
    const badProfile = await post({ profile_id: 42, key_id: "k1", scope: "health", confirm: true });
    expect(badProfile.status).toBe(400);
    expect((await badProfile.json()).error).toBe("Claude scheduling reset requires profile_id as a string or null.");
    const missingKey = await post({ profile_id: null, scope: "health", confirm: true });
    expect(missingKey.status).toBe(400);
    expect((await missingKey.json()).error).toBe("Claude scheduling reset requires key_id.");
    const badScope = await post({ profile_id: null, key_id: "k1", scope: "other", confirm: true });
    expect(badScope.status).toBe(400);
    expect((await badScope.json()).error).toBe("Claude scheduling reset scope must be health or stickiness.");
    const missingConfirm = await post({ profile_id: null, key_id: "k1", scope: "health" });
    expect(missingConfirm.status).toBe(400);
    expect((await missingConfirm.json()).error).toBe("Claude scheduling reset requires confirm: true.");
    const unknown = await post({ profile_id: null, key_id: "missing", scope: "health", confirm: true });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toBe("Claude key not found.");
    const nonObject = await fetch(`${app.url}/api/claude-scheduling/reset`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(["not", "an", "object"])
    });
    expect(nonObject.status).toBe(400);
    expect((await nonObject.json()).error).toBe("claude scheduling reset body must be a JSON object.");

    const healthReset = await post({ profile_id: null, key_id: "k1", scope: "health", confirm: true });
    expect(healthReset.status).toBe(200);
    expect(await healthReset.json()).toEqual({
      profile_id: null,
      key_id: "k1",
      scope: "health",
      health_reset: true,
      stickiness_cleared: 0
    });
    const { body: afterHealth } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterHealth.claude_scheduling.profiles[0].keys[0]).toMatchObject({
      state: "healthy",
      successes: 0,
      failures: 0,
      auth_failures: 0,
      quarantine_until: null,
      last_result_at: null
    });
    expect(afterHealth.claude_scheduling.profiles[0].keys[1]).toMatchObject({
      state: "healthy",
      successes: 1,
      sticky_sessions: 1
    });

    const stickyReset = await post({ profile_id: null, key_id: "k2", scope: "stickiness", confirm: true });
    expect(stickyReset.status).toBe(200);
    expect(await stickyReset.json()).toEqual({
      profile_id: null,
      key_id: "k2",
      scope: "stickiness",
      health_reset: false,
      stickiness_cleared: 1
    });
    const { body: afterSticky } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterSticky.claude_scheduling.profiles[0].keys[1]).toMatchObject({
      state: "healthy",
      successes: 1,
      sticky_sessions: 0
    });
    expect(JSON.stringify(afterSticky.claude_scheduling)).not.toContain("sk-synthetic");
    expect(afterSticky.scheduling_events.filter((event) => event.scope === "claude").map((event) => ({
      kind: event.kind,
      target: event.target_label,
      reset: event.reset_scope,
      from: event.from_state,
      to: event.to_state,
      reason: event.reason
    }))).toEqual([
      { kind: "key_reset", target: "备用", reset: "stickiness", from: null, to: null, reason: null },
      { kind: "key_reset", target: "主密钥", reset: "health", from: null, to: null, reason: null },
      { kind: "state_changed", target: "主密钥", reset: null, from: "healthy", to: "quarantined", reason: "auth" }
    ]);
    expect(JSON.stringify(afterSticky.scheduling_events)).not.toContain("sk-synthetic");
  });
});
