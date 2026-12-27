import { describe, expect, it } from "vitest";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import type { CompactGateConfig, SavedConfigProfile } from "../src/shared/types.js";
import { postJson, startApp } from "./helpers/server-test-utils.js";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function codexProfile(id: string, name: string, apiKey: string): SavedConfigProfile {
  return {
    id,
    name,
    created_at: "2026-12-27T00:00:00.000Z",
    updated_at: "2026-12-27T00:00:00.000Z",
    config: {
      primary: { ...DEFAULT_CONFIG.primary, base_url: "http://127.0.0.1:9101/v1", api_key: apiKey, api_key_env: "" },
      compact: { ...DEFAULT_CONFIG.compact }
    }
  };
}

function configWithCodexProfiles(profiles: SavedConfigProfile[], activeId = profiles[0]?.id ?? null): CompactGateConfig {
  const config = clone(DEFAULT_CONFIG);
  config.profile_scopes = {
    codex: { profiles, active_profile_id: activeId },
    claude: { profiles: [], active_profile_id: null }
  };
  return config;
}

describe("selection reasons", () => {
  it("labels priority, sticky, fixed, forced and empty primary selections", () => {
    let now = 0;
    const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const config = configWithCodexProfiles([
      codexProfile("a", "A", "sk-a"),
      codexProfile("b", "B", "sk-b")
    ]);
    expect(state.preview(config).reason).toBe("priority");

    const first = state.preview(config, { sessionKey: "session-1" });
    state.reserveSelection(first, true);
    state.recordResult(first, 200);
    now += 1_000;
    expect(state.preview(config, { sessionKey: "session-1" }).reason).toBe("sticky");

    const fixed = clone(config);
    fixed.primary_failover.auto_schedule = false;
    expect(state.preview(fixed).reason).toBe("fixed_active");

    state.forceNextProfileSelection(config, "b");
    expect(state.preview(config).reason).toBe("forced_profile");

    const empty = clone(config);
    empty.profile_scopes = { codex: { profiles: [], active_profile_id: null }, claude: { profiles: [], active_profile_id: null } };
    expect(state.preview(empty).reason).toBe("empty");
  });

  it("labels recovering when every primary candidate is quarantined", () => {
    const state = new PrimaryFailoverState({ now: () => 0, random: () => 0 });
    const config = configWithCodexProfiles([
      codexProfile("a", "A", "sk-a"),
      codexProfile("b", "B", "sk-b")
    ]);
    for (let index = 0; index < 2; index += 1) {
      const selection = state.preview(config);
      state.reserveSelection(selection, false);
      state.recordResult(selection, 401);
    }
    expect(state.preview(config).reason).toBe("recovering");
  });

  it("labels Claude key pool reasons for fill, spread, pin, opt-out and recovery", () => {
    const config = clone(DEFAULT_CONFIG);
    config.claude.primary.api_key = "sk-direct";
    config.claude.primary.api_keys = [
      { id: "k1", label: "主", api_key: "sk-1", enabled: true },
      { id: "k2", label: "备", api_key: "sk-2", enabled: true }
    ];
    config.claude.primary.key_strategy = "fill_first";
    const session = { "x-claude-code-session-id": "session-1" };

    const fillPool = new ClaudeKeyPoolState({ now: () => 0, random: () => 0 });
    expect(fillPool.select(config, null, {}, false)?.reason).toBe("priority_fill");
    const pinned = fillPool.select(config, null, session);
    expect(pinned?.reason).toBe("priority_fill");
    fillPool.recordResult(pinned, { status: 200, responseHeaders: {}, streamOutcome: "success", errorSummary: null });
    expect(fillPool.select(config, null, session)?.reason).toBe("session_pin");

    const spread = clone(config);
    spread.claude.primary.key_strategy = "spread";
    expect(new ClaudeKeyPoolState({ now: () => 0, random: () => 0 }).select(spread, null, {}, false)?.reason).toBe("priority_spread");

    const fixed = clone(config);
    fixed.claude.primary.rotation_opt_out = true;
    expect(new ClaudeKeyPoolState({ now: () => 0, random: () => 0 }).select(fixed, null, {}, false)?.reason).toBe("rotation_opt_out");

    const recovering = new ClaudeKeyPoolState({ now: () => 0, random: () => 0 });
    for (let index = 0; index < 3; index += 1) {
      const selection = recovering.select(config, null, {});
      expect(selection).not.toBeNull();
      recovering.recordResult(selection, { status: 401, responseHeaders: {}, streamOutcome: "upstream_http_error", errorSummary: "auth" });
    }
    expect(recovering.select(config, null, {})?.reason).toBe("recovering");
  });
});

it("exposes the primary selection reason in route previews", async () => {
  const app = await startApp();
  const emptyPreview = await postJson(app.url, "/api/test-route", {
    path: "/v1/responses", body: { model: "synthetic", input: "preview" }
  });
  expect(await emptyPreview.json()).toMatchObject({ profile_selection_reason: "empty" });

  const created = await postJson(app.url, "/api/config/profiles", {
    scope: "codex",
    name: "Synthetic Preview",
    config: {
      primary: { base_url: "http://127.0.0.1:9101/v1", api_key: "sk-preview", api_key_env: "" },
      compact: { upstream_mode: "primary" }
    }
  });
  expect(created.status).toBe(200);
  const body = await created.json() as { profile_scopes: { codex: { profiles: Array<{ id: string; name: string }> } } };
  const profileId = body.profile_scopes.codex.profiles.find((profile) => profile.name === "Synthetic Preview")?.id;
  expect(profileId).toBeDefined();
  const applied = await postJson(app.url, "/api/config/profiles/apply", { scope: "codex", profile_id: profileId });
  expect(applied.status).toBe(200);
  const preview = await postJson(app.url, "/api/test-route", {
    path: "/v1/responses", body: { model: "synthetic", input: "preview" }
  });
  // Applying a profile forces the next selection onto it until a request consumes the force.
  expect(await preview.json()).toMatchObject({ profile_selection_reason: "forced_profile" });
});
