import { describe, expect, it } from "vitest";
import { validateHeaderValue } from "node:http";
import { profileIdHeader } from "../src/server/profile-id-header.js";
import { buildUpstreamHeaders } from "../src/server/http-utils.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import {
  isLoopbackAddress,
  resolveRequestScopedProfile
} from "../src/server/request-profile.js";
import type { CompactGateConfig, SavedConfigProfile } from "../src/shared/types.js";

function configWithProfile(scope: "codex" | "claude"): CompactGateConfig {
  const profile: SavedConfigProfile = {
    id: `${scope}-selected`,
    name: `${scope} selected`,
    created_at: "2026-08-16T00:00:00.000Z",
    updated_at: "2026-08-16T00:00:00.000Z",
    config: scope === "codex"
      ? {
          primary: {
            ...DEFAULT_CONFIG.primary,
            base_url: "http://127.0.0.1:9101/v1"
          },
          compact: { ...DEFAULT_CONFIG.compact }
        }
      : {
          claude: {
            ...DEFAULT_CONFIG.claude,
            primary: {
              ...DEFAULT_CONFIG.claude.primary,
              base_url: "http://127.0.0.1:9201"
            }
          }
        }
  };
  return {
    ...structuredClone(DEFAULT_CONFIG),
    profile_scopes: {
      codex: {
        profiles: scope === "codex" ? [profile] : [],
        active_profile_id: null
      },
      claude: {
        profiles: scope === "claude" ? [profile] : [],
        active_profile_id: null
      }
    }
  };
}

describe("request-scoped profiles", () => {
  it("retains extension headers whose names match Object prototype properties", () => {
    const incoming = Object.fromEntries([["__proto__", "incoming"], ["constructor", "ordinary"]]);
    expect(buildUpstreamHeaders(incoming, null)["__proto__"]).toBe("incoming");
    const configured = Object.fromEntries([["__proto__", "configured"]]);
    const result = buildUpstreamHeaders(incoming, null, configured);
    expect(result["__proto__"]).toBe("configured");
    expect(result.constructor).toBe("ordinary");
  });
  it("round trips Unicode IDs without changing ASCII IDs or forwarding selection upstream", () => {
    const base = configWithProfile("claude");
    const id = "本地-🌙";
    base.profile_scopes!.claude!.profiles![0].id = id;
    const wire = profileIdHeader(id);
    validateHeaderValue(...wire);
    const headers = Object.fromEntries([wire]);
    expect(profileIdHeader(wire[1])).toEqual(["x-compactgate-profile", wire[1]]);
    expect(resolveRequestScopedProfile(base, "claude", headers, "::1")?.profileId).toBe(id);
    expect(() => resolveRequestScopedProfile(base, "claude", headers, "192.0.2.1")).toThrow("loopback");
    expect(buildUpstreamHeaders(headers, null)).not.toHaveProperty(wire[0]);
  });
  it("recognizes IPv4 and IPv6 loopback addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("127.12.0.9")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("192.168.1.9")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  it("applies an exact profile to a request snapshot", () => {
    const base = configWithProfile("codex");
    const selected = resolveRequestScopedProfile(
      base,
      "codex",
      { "x-compactgate-profile": "codex-selected" },
      "127.0.0.1"
    );

    expect(selected?.config.primary.base_url).toBe("http://127.0.0.1:9101/v1");
    expect(selected?.config.primary_failover.auto_schedule).toBe(false);
    expect(base.primary.base_url).toBe(DEFAULT_CONFIG.primary.base_url);
    expect(base.profile_scopes?.codex?.active_profile_id).toBeNull();
  });

  it("rejects remote callers and stale IDs", () => {
    const base = configWithProfile("claude");
    expect(() => resolveRequestScopedProfile(
      base,
      "claude",
      { "x-compactgate-profile": "claude-selected" },
      "10.0.0.8"
    )).toThrow("only from loopback clients");
    expect(() => resolveRequestScopedProfile(
      base,
      "claude",
      { "x-compactgate-profile": "missing" },
      "::1"
    )).toThrow("Profile not found: missing");
  });
});
