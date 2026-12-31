import { describe, expect, it } from "vitest";
import { diffPublicConfigs } from "../src/server/config-backup-diff.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { validateImportedConfigContainers } from "../src/server/config-import-validation.js";
import { buildPublicConfig } from "../src/server/config-public.js";
import { mergeRuntimeConfig, validateRuntimeConfig } from "../src/server/config-runtime.js";
import { ConfigError } from "../src/server/config-internals.js";
import type { CompactGateConfig, KeyAdmissionPolicy, SavedConfigProfile } from "../src/shared/types.js";

const limits: KeyAdmissionPolicy = { max_in_flight: 1, max_pending: 4, max_wait_ms: 30_000 };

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

describe("admission config contract", () => {
  it("merges, keeps, clears and exposes per-key admission limits", () => {
    const withPool = mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: {
        api_keys: [{ id: "k1", label: "alpha", api_key: "sk-1", enabled: true, admission: limits }]
      }
    });
    expect(withPool.primary.api_keys?.[0].admission).toEqual(limits);
    const restated = mergeRuntimeConfig(withPool, {
      primary: { api_keys: [{ id: "k1", label: "renamed", enabled: true }] }
    });
    expect(restated.primary.api_keys?.[0].admission).toEqual(limits);
    const cleared = mergeRuntimeConfig(withPool, {
      primary: { api_keys: [{ id: "k1", admission: null }] }
    });
    expect(cleared.primary.api_keys?.[0].admission).toBeUndefined();

    const config: CompactGateConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      profile_scopes: {
        codex: { profiles: [codexProfile("codex-a", "Codex A")], active_profile_id: "codex-a" },
        claude: { profiles: [], active_profile_id: null }
      },
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        api_key: "",
        api_keys: [{ id: "k1", label: "alpha", api_key: "sk-secret", enabled: true, admission: limits }]
      }
    };
    const publicConfig = buildPublicConfig({
      config,
      configPath: "/tmp/compactgate.json",
      lastSavedAt: null,
      revision: "rev-1"
    });
    expect(publicConfig.primary.api_keys?.[0].admission).toEqual(limits);
    expect(JSON.stringify(publicConfig)).not.toContain("sk-secret");

    const changed = buildPublicConfig({
      config: mergeRuntimeConfig(config, {
        primary: { api_keys: [{ id: "k1", admission: { ...limits, max_in_flight: 3 } }] }
      }),
      configPath: "/tmp/compactgate.json",
      lastSavedAt: null,
      revision: "rev-2"
    });
    const diff = diffPublicConfigs(publicConfig, changed);
    const pool = diff.changes.find((change) => change.label.includes("密钥池"));
    expect(pool?.backup).toContain("并发准入 并发 3 / 等待 4 / 30000ms");
  });

  it("rejects malformed admission policies with named errors", () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ max_in_flight: 0, max_pending: 0, max_wait_ms: 0 }, /admission\.max_in_flight must be an integer between 1 and 1024/],
      [{ max_in_flight: 1.5, max_pending: 0, max_wait_ms: 0 }, /admission\.max_in_flight must be an integer/],
      [{ max_in_flight: 1025, max_pending: 0, max_wait_ms: 0 }, /admission\.max_in_flight/],
      [{ max_in_flight: 1, max_pending: -1, max_wait_ms: 0 }, /admission\.max_pending must be an integer between 0 and 1024/],
      [{ max_in_flight: 1, max_pending: 1025, max_wait_ms: 0 }, /admission\.max_pending/],
      [{ max_in_flight: 1, max_pending: 0, max_wait_ms: -1 }, /admission\.max_wait_ms must be an integer between 0 and 3600000/],
      [{ max_in_flight: 1, max_pending: 0, max_wait_ms: 3_600_001 }, /admission\.max_wait_ms/],
      [{ max_in_flight: 1, max_pending: 0, max_wait_ms: 1.5 }, /admission\.max_wait_ms/],
      [{ max_in_flight: "1", max_pending: 0, max_wait_ms: 0 }, /admission\.max_in_flight/],
      ["on", /admission must be a JSON object or null/]
    ];
    for (const [admission, expected] of cases) {
      expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, {
        primary: { api_keys: [{ id: "k1", admission }] }
      })).toThrowError(ConfigError);
      expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, {
        primary: { api_keys: [{ id: "k1", admission }] }
      })).toThrowError(expected);
    }
    expect(() => mergeRuntimeConfig(DEFAULT_CONFIG, {
      primary: { api_keys: [{ id: "k1", admission: { max_in_flight: 1, max_pending: 0 } }] }
    })).toThrowError(/admission\.max_wait_ms must be an integer/);

    const broken = structuredClone(DEFAULT_CONFIG);
    broken.primary.api_keys = [{ id: "k1", label: "", api_key: "sk", enabled: true, admission: { max_in_flight: 0, max_pending: 0, max_wait_ms: 0 } }];
    expect(() => validateRuntimeConfig(broken)).toThrowError(/admission\.max_in_flight/);

    expect(() => validateImportedConfigContainers({
      primary: { api_keys: [{ id: "k1", admission: { max_in_flight: "1" } }] }
    })).toThrowError(/admission\.max_in_flight must be a number/);
    expect(() => validateImportedConfigContainers({
      primary: { api_keys: [{ id: "k1", admission: [] }] }
    })).toThrowError(/admission must be a JSON object/);
    expect(() => validateImportedConfigContainers({
      primary: { api_keys: [{ id: "k1", admission: null }] }
    })).not.toThrow();
  });
});
