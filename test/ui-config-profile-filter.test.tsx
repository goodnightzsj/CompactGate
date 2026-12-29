// @vitest-environment jsdom
import { useState } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigProfileScope, PublicConfig } from "../src/shared/types.js";
import { ConfigProfilesPanel } from "../src/ui/config/ConfigProfilesPanel.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("ConfigProfilesPanel profile filter", () => {
  it("filters profiles and keeps counts scoped to the visible client", () => {
    const config = makeConfig();
    const codexMarkup = renderToStaticMarkup(
      <ConfigProfilesPanel
        {...panelProps(config)}
        filterQuery="beta"
        onFilterQueryChange={() => undefined}
        displayScope="codex"
      />
    );
    expect(codexMarkup).toContain("Codex 档案 Beta");
    expect(codexMarkup).not.toContain("Codex 档案 Alpha");
    expect(codexMarkup).toContain("匹配 1 / 2 个档案");
    expect(codexMarkup).toContain("清除查找");
    expect(codexMarkup).toContain("清除档案查找后可调整顺序");

    const claudeMarkup = renderToStaticMarkup(
      <ConfigProfilesPanel
        {...panelProps(config)}
        filterQuery="gamma"
        onFilterQueryChange={() => undefined}
        displayScope="claude"
      />
    );
    expect(claudeMarkup).toContain("Claude 档案 Gamma");
    expect(claudeMarkup).toContain("匹配 1 / 1 个档案");

    const emptyMarkup = renderToStaticMarkup(
      <ConfigProfilesPanel
        {...panelProps(config)}
        filterQuery="zzz"
        onFilterQueryChange={() => undefined}
      />
    );
    expect(emptyMarkup).toContain("匹配 0 / 3 个档案");
    expect(emptyMarkup).toContain("没有匹配的档案");
  });

  it("updates visible profiles and clears the filter while keeping the active profile in status", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness config={makeConfig()} />));
      const input = container.querySelector<HTMLInputElement>(".profile-filter-input")!;
      expect(container.querySelectorAll(".profile-card-codex .profile-item")).toHaveLength(2);
      expect(container.querySelector(".profile-filter-count")?.textContent).toBe("共 3 个档案");

      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "beta");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.querySelectorAll(".profile-card-codex .profile-item")).toHaveLength(1);
      expect(container.querySelector(".profile-card-codex .profile-item")?.getAttribute("aria-label")).toBe("Codex 档案 Beta");
      expect(container.querySelector(".profile-card-codex .profile-card-status")?.textContent).toContain("Alpha");
      expect(container.querySelector(".profile-card-codex .profile-card-status")?.textContent).toContain("匹配：1");
      expect(container.querySelector(".profile-card-claude .profile-filter-empty")?.textContent).toContain("没有匹配的档案");
      expect(container.querySelector(".profile-filter-count")?.textContent).toBe("匹配 1 / 3 个档案");
      const handle = container.querySelector<HTMLButtonElement>(".profile-card-codex .profile-item-handle")!;
      expect(handle.disabled).toBe(true);
      expect(handle.title).toBe("清除档案查找后可调整顺序");

      const clear = container.querySelector<HTMLButtonElement>(".profile-filter-clear")!;
      await act(async () => { clear.click(); });
      expect(container.querySelectorAll(".profile-card-codex .profile-item")).toHaveLength(2);
      expect(input.value).toBe("");
      expect(container.querySelector(".profile-filter-count")?.textContent).toBe("共 3 个档案");
      expect(container.querySelector(".profile-filter-clear")).toBeNull();
      expect(container.querySelector<HTMLButtonElement>(".profile-card-codex .profile-item-handle")?.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

function Harness({ config }: { config: PublicConfig }) {
  const [query, setQuery] = useState("");
  return (
    <ConfigProfilesPanel
      {...panelProps(config)}
      filterQuery={query}
      onFilterQueryChange={setQuery}
    />
  );
}

function panelProps(
  config: PublicConfig
): Omit<Parameters<typeof ConfigProfilesPanel>[0], "filterQuery" | "onFilterQueryChange" | "displayScope"> {
  return {
    config,
    profileName: "Alpha",
    profileCreateMode: false,
    claudeProfileCreateMode: false,
    onCreateModeChange: () => undefined,
    selectedProfileId: "alpha",
    profileState: "idle",
    profileError: null,
    claudeProfileName: "Gamma",
    selectedClaudeProfileId: "gamma",
    claudeProfileState: "idle",
    claudeProfileError: null,
    onProfileNameChange: () => undefined,
    onClaudeProfileNameChange: () => undefined,
    onSelectedProfileChange: () => undefined,
    onSaveProfile: () => Promise.resolve(true),
    onApplyProfile: () => Promise.resolve(),
    onUpdateProfile: () => Promise.resolve(true),
    onReorderProfiles: () => Promise.resolve(),
    onDuplicateProfile: () => Promise.resolve(),
    onCreateProfileForOtherScope: () => undefined,
    onDeleteProfile: () => Promise.resolve()
  };
}

function makeConfig(): PublicConfig {
  return {
    profile_scopes: {
      codex: {
        profiles: [
          makeProfile("codex", "Alpha", "alpha"),
          makeProfile("codex", "Beta", "beta")
        ],
        active_profile_id: "alpha"
      },
      claude: {
        profiles: [makeProfile("claude", "Gamma", "gamma")],
        active_profile_id: "gamma"
      }
    }
  } as unknown as PublicConfig;
}

function makeProfile(
  scope: ConfigProfileScope,
  name: string,
  id: string
): PublicConfig["profiles"][number] {
  const claude = scope === "claude";
  return {
    id,
    scope,
    name,
    created_at: "2026-12-30T00:00:00.000Z",
    updated_at: "2026-12-30T00:00:00.000Z",
    primary_base_url: claude ? null : `https://${id}.primary.example/v1`,
    primary_state_domain_id: null,
    primary_reasoning_effort: null,
    compact_base_url: claude ? null : `https://${id}.compact.example/v1`,
    claude_primary_base_url: claude ? "https://api.anthropic.com" : null,
    claude_compact_base_url: null,
    primary_host: claude ? null : `${id}.primary.example`,
    compact_host: claude ? null : `${id}.compact.example`,
    claude_primary_host: claude ? "api.anthropic.com" : null,
    claude_compact_host: null,
    claude_primary_model_override: claude ? "claude-sonnet-4-5" : null,
    claude_compact_model_override: null,
    claude_model_map: null,
    compact_upstream_mode: claude ? null : "split",
    claude_compact_upstream_mode: null,
    primary_upstream_protocol: claude ? null : "openai_responses",
    compact_upstream_protocol: claude ? null : "openai_responses",
    claude_primary_upstream_protocol: claude ? "anthropic_messages" : null,
    claude_compact_upstream_protocol: null,
    stored_api_key_count: 0
  };
}
