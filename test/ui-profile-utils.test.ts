import { describe, expect, it } from "vitest";
import type { PublicConfig } from "../src/shared/types.js";
import { nextUniqueProfileName, profileMatchesQuery } from "../src/ui/config/profile-utils.js";

describe("nextUniqueProfileName", () => {
  it("returns the base name when it is free", () => {
    expect(nextUniqueProfileName("live", ["prod", "staging"])).toBe("live");
  });

  it("appends a counter when the base name is taken", () => {
    expect(nextUniqueProfileName("live", ["live", "prod"])).toBe("live 2");
  });

  it("keeps counting until it finds a free name", () => {
    expect(nextUniqueProfileName("live", ["live", "live 2", "live 3"])).toBe("live 4");
  });
});

describe("profileMatchesQuery", () => {
  it("matches names, hosts, models and protocols across multiple terms", () => {
    const codex = profile();
    expect(profileMatchesQuery(codex, "")).toBe(true);
    expect(profileMatchesQuery(codex, "   ")).toBe(true);
    expect(profileMatchesQuery(codex, "ALPHA")).toBe(true);
    expect(profileMatchesQuery(codex, "alpha compact.example")).toBe(true);
    expect(profileMatchesQuery(codex, "openai chat")).toBe(true);
    expect(profileMatchesQuery(codex, "alpha missing.example")).toBe(false);
  });

  it("matches Claude model maps, overrides and OAuth connections", () => {
    const claude = profile({
      id: "claude-prod",
      scope: "claude",
      name: "Claude Prod",
      primary_host: null,
      compact_host: null,
      claude_primary_host: "api.anthropic.com",
      claude_compact_host: "compact.anthropic.com",
      claude_primary_model_override: "claude-sonnet-4-5",
      claude_model_map: {
        default: "claude-sonnet-4-5",
        opus: "claude-opus-4-5",
        sonnet: "claude-sonnet-4-5",
        haiku: "claude-haiku-4-5",
        reasoning: "claude-opus-4-5",
        subagent: "claude-haiku-4-5"
      },
      claude_primary_upstream_protocol: "anthropic_messages",
      oauth_account_id: "acct-42"
    });
    expect(profileMatchesQuery(claude, "claude prod anthropic")).toBe(true);
    expect(profileMatchesQuery(claude, "claude-opus-4-5")).toBe(true);
    expect(profileMatchesQuery(claude, "sonnet-4-5")).toBe(true);
    expect(profileMatchesQuery(claude, "oauth acct-42")).toBe(true);
    expect(profileMatchesQuery(claude, "codex")).toBe(false);
  });
});

function profile(overrides: Partial<PublicConfig["profiles"][number]> = {}): PublicConfig["profiles"][number] {
  return {
    id: "alpha",
    scope: "codex",
    name: "Alpha",
    created_at: "2026-12-30T00:00:00.000Z",
    updated_at: "2026-12-30T00:00:00.000Z",
    primary_base_url: "https://primary.example/v1",
    primary_state_domain_id: null,
    primary_reasoning_effort: null,
    compact_base_url: "https://compact.example/v1",
    claude_primary_base_url: null,
    claude_compact_base_url: null,
    primary_host: "primary.example",
    compact_host: "compact.example",
    claude_primary_host: null,
    claude_compact_host: null,
    claude_primary_model_override: null,
    claude_compact_model_override: null,
    claude_model_map: null,
    compact_upstream_mode: "split",
    claude_compact_upstream_mode: null,
    primary_upstream_protocol: "openai_responses",
    compact_upstream_protocol: "openai_chat",
    claude_primary_upstream_protocol: null,
    claude_compact_upstream_protocol: null,
    stored_api_key_count: 1,
    ...overrides
  };
}
