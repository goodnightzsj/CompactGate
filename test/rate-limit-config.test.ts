import { describe, expect, it } from "vitest";
import { diffPublicConfigs } from "../src/server/config-backup-diff.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { validateImportedConfigContainers } from "../src/server/config-import-validation.js";
import { buildPublicConfig } from "../src/server/config-public.js";
import { reScopeProfileConfig } from "../src/server/config-profile-scope.js";
import { mergeRuntimeConfig, validateRuntimeConfig } from "../src/server/config-runtime.js";
import { ConfigError } from "../src/server/config-internals.js";
import type { CompactGateConfig, KeyRateLimitPolicy, SavedConfigProfile } from "../src/shared/types.js";

const policy: KeyRateLimitPolicy = { max_requests: 60, window_ms: 60_000 };

function codexProfile(id: string, name: string): SavedConfigProfile {
  return {
    id,
    name,
    created_at: "2026-06-06T00:00:00.000Z",
    updated_at: "2026-06-06T00:00:00.000Z",
    config: {
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        base_url: "https://api.example.test/v1",
        api_key: "sk-primary"
      },
      compact: structuredClone(DEFAULT_CONFIG.compact)
    }
  };
}

describe("rate limit config contract", () => {
  it("merges, keeps, clears and exposes per-key rate limits", () => {
    const withPool = mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: {
        api_keys: [{ id: "k1", label: "alpha", api_key: "sk-1", enabled: true, rate_limit: policy }]
      }
    });
    expect(withPool.primary.api_keys?.[0].rate_limit).toEqual(policy);
    const restated = mergeRuntimeConfig(withPool, {
      primary: { api_keys: [{ id: "k1", label: "renamed", enabled: true }] }
    });
    expect(restated.primary.api_keys?.[0].rate_limit).toEqual(policy);
    const replaced = mergeRuntimeConfig(withPool, {
      primary: { api_keys: [{ id: "k1", rate_limit: { max_requests: 5, window_ms: 1_000 } }] }
    });
    expect(replaced.primary.api_keys?.[0].rate_limit).toEqual({ max_requests: 5, window_ms: 1_000 });
    const cleared = mergeRuntimeConfig(withPool, {
      primary: { api_keys: [{ id: "k1", rate_limit: null }] }
    });
    expect(cleared.primary.api_keys?.[0].rate_limit).toBeUndefined();

    const config: CompactGateConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      profile_scopes: {
        codex: { profiles: [codexProfile("codex-a", "Codex A")], active_profile_id: "codex-a" },
        claude: { profiles: [], active_profile_id: null }
      },
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        api_key: "",
        api_keys: [{ id: "k1", label: "alpha", api_key: "sk-secret", enabled: true, rate_limit: policy }]
      }
    };
    const publicConfig = buildPublicConfig({
      config,
      configPath: "/tmp/compactgate.json",
      lastSavedAt: null,
      revision: "rev-1"
    });
    expect(publicConfig.primary.api_keys?.[0].rate_limit).toEqual(policy);
    expect(JSON.stringify(publicConfig)).not.toContain("sk-secret");

    const changed = buildPublicConfig({
      config: mergeRuntimeConfig(config, {
        primary: { api_keys: [{ id: "k1", rate_limit: { max_requests: 12, window_ms: 2_000 } }] }
      }),
      configPath: "/tmp/compactgate.json",
      lastSavedAt: null,
      revision: "rev-2"
    });
    const diff = diffPublicConfigs(publicConfig, changed);
    const pool = diff.changes.find((change) => change.label.includes("密钥池"));
    expect(pool?.backup).toContain("速率限制 每 2000ms 最多 12 次");
    expect(pool?.current).toContain("速率限制 每 60000ms 最多 60 次");
  });

  it("rejects malformed rate limit policies with named errors", () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ max_requests: 0, window_ms: 60_000 }, /rate_limit\.max_requests must be an integer between 1 and 100000/],
      [{ max_requests: 100_001, window_ms: 60_000 }, /rate_limit\.max_requests/],
      [{ max_requests: 1.5, window_ms: 60_000 }, /rate_limit\.max_requests/],
      [{ max_requests: "1", window_ms: 60_000 }, /rate_limit\.max_requests/],
      [{ max_requests: 1, window_ms: 999 }, /rate_limit\.window_ms must be an integer between 1000 and 3600000/],
      [{ max_requests: 1, window_ms: 3_600_001 }, /rate_limit\.window_ms/],
      [{ max_requests: 1, window_ms: 1_000.5 }, /rate_limit\.window_ms/],
      ["on", /rate_limit must be a JSON object or null/]
    ];
    for (const [rate_limit, expected] of cases) {
      expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, {
        primary: { api_keys: [{ id: "k1", rate_limit }] }
      })).toThrowError(ConfigError);
      expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, {
        primary: { api_keys: [{ id: "k1", rate_limit }] }
      })).toThrowError(expected);
    }
    expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: { api_keys: [{ id: "k1", rate_limit: { max_requests: 1 } }] }
    })).toThrowError(/rate_limit\.window_ms must be an integer/);

    const broken = structuredClone(DEFAULT_CONFIG);
    broken.primary.api_keys = [{ id: "k1", label: "", api_key: "sk", enabled: true, rate_limit: { max_requests: 0, window_ms: 1_000 } }];
    expect(() => validateRuntimeConfig(broken)).toThrowError(/rate_limit\.max_requests/);

    expect(() => validateImportedConfigContainers({
      primary: { api_keys: [{ id: "k1", rate_limit: { max_requests: "1" } }] }
    })).toThrowError(/rate_limit\.max_requests must be a number/);
    expect(() => validateImportedConfigContainers({
      primary: { api_keys: [{ id: "k1", rate_limit: [] }] }
    })).toThrowError(/rate_limit must be a JSON object/);
    expect(() => validateImportedConfigContainers({
      primary: { api_keys: [{ id: "k1", rate_limit: null }] }
    })).not.toThrow();
  });

  it("carries the per-key rate limit when a profile is re-filed across scopes", () => {
    const source = {
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        base_url: "https://api.example.test/v1",
        api_key: "",
        api_keys: [{ id: "k1", label: "alpha", api_key: "sk-1", enabled: true, rate_limit: policy }]
      },
      compact: structuredClone(DEFAULT_CONFIG.compact)
    };
    const moved = reScopeProfileConfig(source, "codex", "claude");
    expect("claude" in moved && moved.claude.primary.api_keys?.[0].rate_limit).toEqual(policy);
  });
});
