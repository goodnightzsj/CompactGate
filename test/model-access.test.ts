import { describe, expect, it } from "vitest";
import { CompactionBridgeStore } from "../src/server/compaction-bridge.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { buildPublicConfig } from "../src/server/config-public.js";
import { mergeRuntimeConfig, validateRuntimeConfig } from "../src/server/config-runtime.js";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import { ConfigError } from "../src/server/config-internals.js";
import { ModelAccessDeniedError } from "../src/server/model-access.js";
import { buildPrimaryOpenAiProxyPlan } from "../src/server/openai-proxy-plan.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import { codexPrimaryCandidates } from "../src/server/primary-failover-candidates.js";
import { modelAccessAllows, modelAccessAllowsAll, modelAccessSummary } from "../src/shared/model-access.js";
import type {
  CompactGateConfig,
  ModelAccessPolicy,
  SavedConfigProfile,
  UpstreamApiKey
} from "../src/shared/types.js";

function policy(mode: ModelAccessPolicy["mode"], models: string[] = []): ModelAccessPolicy {
  return { mode, models };
}

function key(id: string, label: string, apiKey: string, modelAccess?: ModelAccessPolicy): UpstreamApiKey {
  return { id, label, api_key: apiKey, enabled: true, ...(modelAccess ? { model_access: modelAccess } : {}) };
}

function codexProfile(
  id: string,
  name: string,
  options: { modelAccess?: ModelAccessPolicy; keys?: UpstreamApiKey[]; apiKey?: string } = {}
): SavedConfigProfile {
  return {
    id,
    name,
    created_at: "2026-06-06T00:00:00.000Z",
    updated_at: "2026-06-06T00:00:00.000Z",
    config: {
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        base_url: "https://api.example.test/v1",
        api_key: options.apiKey ?? (options.keys ? "" : "sk-primary"),
        ...(options.keys ? { api_keys: options.keys } : {}),
        ...(options.modelAccess ? { model_access: options.modelAccess } : {})
      },
      compact: structuredClone(DEFAULT_CONFIG.compact)
    }
  };
}

function configWithProfiles(
  profiles: SavedConfigProfile[],
  overrides: Partial<CompactGateConfig> = {}
): CompactGateConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    profile_scopes: {
      codex: { profiles, active_profile_id: profiles[0]?.id ?? null },
      claude: { profiles: [], active_profile_id: null }
    },
    ...overrides
  };
}

function failoverState(): PrimaryFailoverState {
  return new PrimaryFailoverState({ now: () => 0, random: () => 0 });
}

describe("shared model access policy", () => {
  it("matches exact trimmed model names and treats absent/empty names as unfiltered", () => {
    expect(modelAccessAllows(undefined, "gpt-a")).toBe(true);
    expect(modelAccessAllows(policy("all"), "gpt-a")).toBe(true);
    expect(modelAccessAllows(policy("allowlist", ["gpt-a"]), "gpt-a")).toBe(true);
    expect(modelAccessAllows(policy("allowlist", ["gpt-a"]), " gpt-a ")).toBe(true);
    expect(modelAccessAllows(policy("allowlist", ["gpt-a"]), "gpt-b")).toBe(false);
    expect(modelAccessAllows(policy("denylist", ["gpt-b"]), "gpt-a")).toBe(true);
    expect(modelAccessAllows(policy("denylist", ["gpt-b"]), "gpt-b")).toBe(false);
    expect(modelAccessAllows(policy("allowlist", ["gpt-a"]), null)).toBe(true);
    expect(modelAccessAllows(policy("allowlist", ["gpt-a"]), "")).toBe(true);
  });

  it("intersects route and key layers and reports the first denying layer", () => {
    const route = { label: "primary.model_access", policy: policy("allowlist", ["gpt-a", "gpt-b"]) };
    const keyLayer = { label: "primary.api_keys[k].model_access", policy: policy("denylist", ["gpt-b"]) };
    expect(modelAccessAllowsAll([route, keyLayer], "gpt-a")).toEqual({ allowed: true });
    expect(modelAccessAllowsAll([route, keyLayer], "gpt-b")).toEqual({ allowed: false, deniedBy: keyLayer });
    expect(modelAccessAllowsAll([route, keyLayer], "gpt-c")).toEqual({ allowed: false, deniedBy: route });
    expect(modelAccessSummary(undefined)).toBe("全部模型");
    expect(modelAccessSummary(policy("allowlist", ["gpt-a", "gpt-b"]))).toBe("仅允许：gpt-a、gpt-b");
    expect(modelAccessSummary(policy("denylist", ["gpt-c"]))).toBe("禁止：gpt-c");
  });
});

describe("model access config contract", () => {
  it("merges, clears and validates route and key policies", () => {
    const merged = mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: { model_access: policy("allowlist", ["gpt-a"]) },
      claude: { primary: { model_access: policy("denylist", ["claude-x"]) } }
    });
    expect(merged.primary.model_access).toEqual(policy("allowlist", ["gpt-a"]));
    expect(merged.claude.primary.model_access).toEqual(policy("denylist", ["claude-x"]));
    expect(() => validateRuntimeConfig(merged)).not.toThrow();

    // Omitted keeps the baseline, null clears it.
    const kept = mergeRuntimeConfig(merged, { primary: { api_key: "sk-other" } });
    expect(kept.primary.model_access).toEqual(policy("allowlist", ["gpt-a"]));
    const cleared = mergeRuntimeConfig(merged, { primary: { model_access: null } });
    expect(cleared.primary.model_access).toBeUndefined();

    const withPool = mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: {
        api_keys: [{ id: "k1", label: "key", api_key: "sk-1", enabled: true, model_access: policy("allowlist", ["gpt-a"]) }]
      }
    });
    expect(withPool.primary.api_keys?.[0].model_access).toEqual(policy("allowlist", ["gpt-a"]));
    // Restating a pool entry without model_access keeps the stored policy.
    const restated = mergeRuntimeConfig(withPool, {
      primary: { api_keys: [{ id: "k1", label: "renamed", enabled: true }] }
    });
    expect(restated.primary.api_keys?.[0].model_access).toEqual(policy("allowlist", ["gpt-a"]));
    const clearedKey = mergeRuntimeConfig(withPool, {
      primary: { api_keys: [{ id: "k1", model_access: null }] }
    });
    expect(clearedKey.primary.api_keys?.[0].model_access).toBeUndefined();
  });

  it("rejects malformed policies with named config errors", () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ mode: "all", models: ["gpt-a"] }, /model_access\.models must be empty when mode is "all"/],
      [{ mode: "allowlist", models: [] }, /model_access\.models must contain at least one model/],
      [{ mode: "denylist", models: [] }, /model_access\.models must contain at least one model/],
      [{ mode: "allowlist", models: ["gpt-*"] }, /wildcards are not supported/],
      [{ mode: "allowlist", models: ["gpt-a", "gpt-a"] }, /duplicate model: gpt-a/],
      [{ mode: "maybe", models: [] }, /must be an object with mode/],
      ["allowlist", /must be a JSON object or null/],
      [{ mode: "allowlist", models: "gpt-a" }, /models must be an array/]
    ];
    for (const [modelAccess, expected] of cases) {
      expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, { primary: { model_access: modelAccess } }))
        .toThrowError(ConfigError);
      expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, { primary: { model_access: modelAccess } }))
        .toThrowError(expected);
    }
    const trimmed = mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: { model_access: { mode: "allowlist", models: [" gpt-a "] } }
    });
    expect(trimmed.primary.model_access).toEqual(policy("allowlist", ["gpt-a"]));
    expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: { api_keys: [{ id: "k1", model_access: { mode: "allowlist", models: [] } }] }
    })).toThrowError(/api_keys\[0\]\.model_access\.models must contain at least one model/);
    // The raw validator catches bad shapes that skipped merge normalization.
    const broken = structuredClone(DEFAULT_CONFIG);
    broken.primary.model_access = { mode: "allowlist", models: ["gpt-*"] };
    expect(() => validateRuntimeConfig(broken)).toThrowError(/wildcards are not supported/);
  });

  it("exposes route and key policies in the public config without leaking keys", () => {
    const config: CompactGateConfig = {
      ...configWithProfiles([codexProfile("codex-a", "Codex A")]),
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        api_key: "",
        api_keys: [key("k1", "备用", "sk-secret-1", policy("allowlist", ["gpt-a"]))],
        model_access: policy("denylist", ["gpt-z"])
      }
    };
    const publicConfig = buildPublicConfig({
      config,
      configPath: "/tmp/compactgate.json",
      lastSavedAt: null,
      revision: "rev-1"
    });
    expect(publicConfig.primary.model_access).toEqual(policy("denylist", ["gpt-z"]));
    expect(publicConfig.primary.api_keys?.[0].model_access).toEqual(policy("allowlist", ["gpt-a"]));
    expect(JSON.stringify(publicConfig)).not.toContain("sk-secret-1");
  });
});

describe("primary failover model access", () => {
  it("narrows candidates per mapped model and refuses with model_not_available", () => {
    const config = configWithProfiles([
      codexProfile("codex-a", "Codex A", {
        keys: [
          key("k1", "alpha", "sk-1", policy("allowlist", ["gpt-a"])),
          key("k2", "beta", "sk-2", policy("allowlist", ["gpt-b"]))
        ]
      })
    ]);
    const state = failoverState();

    expect(state.preview(config, { model: "gpt-a" }).keyId).toBe("k1");
    expect(state.preview(config, { model: "gpt-b" }).keyId).toBe("k2");

    const denied = state.preview(config, { model: "gpt-c" });
    expect(denied.reason).toBe("model_not_available");
    expect(denied.modelAccessError).toContain('Model "gpt-c" is not allowed');
    expect(denied.modelAccessError).toContain("primary.api_keys[alpha].model_access");
    // A refused request never reserves or touches key health.
    expect(state.snapshot(config).candidates.every((candidate) => candidate.state === "healthy")).toBe(true);
  });

  it("intersects route and key policies so neither can widen the other", () => {
    const config = configWithProfiles([
      codexProfile("codex-a", "Codex A", {
        modelAccess: policy("allowlist", ["gpt-a", "gpt-b"]),
        keys: [key("k1", "alpha", "sk-1", policy("denylist", ["gpt-b"]))]
      })
    ]);
    const state = failoverState();
    expect(state.preview(config, { model: "gpt-a" }).reason).toBe("priority");
    const denied = state.preview(config, { model: "gpt-b" });
    expect(denied.reason).toBe("model_not_available");
    expect(denied.modelAccessError).toContain("primary.api_keys[alpha].model_access");
    const routeDenied = state.preview(config, { model: "gpt-c" });
    expect(routeDenied.modelAccessError).toContain("primary.model_access");
  });

  it("reports a conflict instead of moving a pinned session to another candidate", () => {
    const config = configWithProfiles([
      codexProfile("codex-a", "Codex A", {
        keys: [
          key("k1", "alpha", "sk-1", policy("allowlist", ["gpt-a"])),
          key("k2", "beta", "sk-2", policy("allowlist", ["gpt-a", "gpt-b"]))
        ]
      })
    ]);
    const state = failoverState();
    const first = state.preview(config, { model: "gpt-a", sessionKey: "session-1" });
    expect(first.keyId).toBe("k1");
    state.reserveSelection(first, config.primary_failover.auto_schedule);

    const denied = state.preview(config, { model: "gpt-b", sessionKey: "session-1" });
    expect(denied.reason).toBe("model_not_available");
    expect(denied.modelAccessError).toContain('pinned candidate "Codex A · alpha"');
    expect(denied.keyId).toBe("k1");
  });

  it("refuses forced and fixed profiles excluded by the route policy", () => {
    const config = configWithProfiles([
      codexProfile("codex-a", "Codex A", { modelAccess: policy("allowlist", ["gpt-a"]) }),
      codexProfile("codex-b", "Codex B", { modelAccess: policy("allowlist", ["gpt-b"]) })
    ]);
    const state = failoverState();
    expect(state.forceNextProfileSelection(config, "codex-b")).toBe(true);
    const forced = state.preview(config, { model: "gpt-a" });
    expect(forced.reason).toBe("model_not_available");
    expect(forced.profileId).toBe("codex-b");
    expect(forced.modelAccessError).toContain("primary.model_access");

    const fixed = { ...config, primary_failover: { ...config.primary_failover, auto_schedule: false } };
    const fixedState = failoverState();
    const denied = fixedState.preview(fixed, { model: "gpt-b" });
    expect(denied.reason).toBe("model_not_available");
    expect(denied.profileId).toBe("codex-a");
  });

  it("enforces the runtime route policy when no profiles are configured", () => {
    const config: CompactGateConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      primary: { ...structuredClone(DEFAULT_CONFIG.primary), model_access: policy("allowlist", ["gpt-a"]) }
    };
    const state = failoverState();
    expect(state.preview(config, { model: "gpt-a" }).reason).toBe("empty");
    const denied = state.preview(config, { model: "gpt-b" });
    expect(denied.reason).toBe("model_not_available");
    expect(denied.modelAccessError).toContain("primary.model_access");
    // A request without a model (e.g. model catalog probe) is not filtered here.
    expect(state.preview(config, { model: null }).reason).toBe("empty");
  });

  it("throws ModelAccessDeniedError while planning before any reservation or upstream attempt", () => {
    const config = configWithProfiles([
      codexProfile("codex-a", "Codex A", { modelAccess: policy("allowlist", ["gpt-a"]) })
    ]);
    const state = failoverState();
    const buildPlan = (model: string) => buildPrimaryOpenAiProxyPlan({
      config,
      url: new URL("http://compactgate.local/v1/responses"),
      headers: { "content-type": "application/json" },
      rawBody: Buffer.from(JSON.stringify({ model, input: "hi" })),
      endpoint: "/responses",
      compactionBridge: new CompactionBridgeStore(),
      primaryFailover: state
    });
    expect(() => buildPlan("gpt-b")).toThrowError(ModelAccessDeniedError);
    expect(state.snapshot(config).candidates.every((candidate) => candidate.in_flight === 0)).toBe(true);
    const plan = buildPlan("gpt-a");
    expect(plan.primarySelection?.profileId).toBe("codex-a");
    expect(codexPrimaryCandidates(config)).toHaveLength(1);
  });
});

describe("Claude key pool model access", () => {
  const headers = { "x-claude-code-session-id": "session-1" };

  function claudeSetup(pool: UpstreamApiKey[], routePolicy?: ModelAccessPolicy) {
    const config: CompactGateConfig = structuredClone(DEFAULT_CONFIG);
    config.claude.primary.api_keys = pool;
    if (routePolicy) {
      config.claude.primary.model_access = routePolicy;
    }
    return { state: new ClaudeKeyPoolState({ now: () => 0, random: () => 0.5 }), config };
  }

  it("filters pooled keys by model and reports an explicit refusal when none allow it", () => {
    const { state, config } = claudeSetup([
      key("k1", "alpha", "sk-1", policy("allowlist", ["claude-a"])),
      key("k2", "beta", "sk-2", policy("allowlist", ["claude-b"]))
    ]);
    expect(state.select(config, "claude-profile", headers, true, "claude-a")?.keyId).toBe("k1");
    expect(state.select(config, "claude-profile", headers, true, "claude-b")?.keyId).toBe("k2");
    expect(() => state.select(config, "claude-profile", headers, true, "claude-c"))
      .toThrowError(ModelAccessDeniedError);
    expect(() => state.select(config, "claude-profile", headers, true, "claude-c"))
      .toThrowError(/claude\.primary\.api_keys\[alpha\]\.model_access/);
  });

  it("applies the route policy even for a direct-only credential", () => {
    const { state, config } = claudeSetup([], policy("denylist", ["claude-x"]));
    expect(state.select(config, "claude-profile", headers, true, "claude-a")).toBeNull();
    expect(() => state.select(config, "claude-profile", headers, true, "claude-x"))
      .toThrowError(/claude\.primary\.model_access/);
    expect(() => state.previewKey(config, "claude-profile", headers, "claude-x"))
      .toThrowError(ModelAccessDeniedError);
  });

  it("treats a pinned session key excluded by policy as a conflict", () => {
    const { state, config } = claudeSetup([
      key("k1", "alpha", "sk-1", policy("allowlist", ["claude-a"])),
      key("k2", "beta", "sk-2", policy("allowlist", ["claude-a", "claude-b"]))
    ]);
    const first = state.select(config, "claude-profile", headers, true, "claude-a")!;
    expect(first.keyId).toBe("k1");
    state.recordResult(first, { status: 200, responseHeaders: {} });

    expect(() => state.select(config, "claude-profile", headers, true, "claude-b"))
      .toThrowError(/pinned key "alpha"/);
  });

  it("treats a fixed first key excluded by policy as a conflict", () => {
    const { state, config } = claudeSetup([
      key("k1", "alpha", "sk-1", policy("allowlist", ["claude-a"])),
      key("k2", "beta", "sk-2", policy("allowlist", ["claude-b"]))
    ]);
    config.claude.primary.rotation_opt_out = true;
    expect(() => state.select(config, "claude-profile", headers, true, "claude-b"))
      .toThrowError(/fixed key "alpha"/);
  });
});
