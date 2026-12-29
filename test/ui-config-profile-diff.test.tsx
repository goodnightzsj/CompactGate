// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigProfileScope, PublicConfig } from "../src/shared/types.js";
import { ProfileScopeCard } from "../src/ui/config/ProfileScopeCard.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("ProfileScopeCard profile diff", () => {
  it("loads a profile diff on demand, toggles it closed and retries errors", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const requests: string[] = [];
    let failNext = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      requests.push(url);
      if (failNext) {
        failNext = false;
        return Response.json({ error: "profile diff failed" }, { status: 503 });
      }
      return Response.json({
        scope: "codex",
        profile_id: "alpha",
        profile_name: "Alpha",
        changes: [{
          path: "primary.model_override",
          label: "Codex 主路由 · 主模型覆盖",
          current: "beta-model",
          backup: "alpha-model"
        }],
        truncated: false
      });
    }));
    const config = makeConfig();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ProfileScopeCard {...cardProps(config)} />));
      const button = container.querySelector<HTMLButtonElement>(".profile-diff-button")!;
      expect(button.textContent).toBe("对比");
      await act(async () => button.click());
      expect(requests[0]).toBe("/api/config/profiles/diff?scope=codex&profile_id=alpha");
      expect(container.querySelector(".profile-item-diff .error-banner")?.textContent).toContain("档案对比失败：profile diff failed");

      await act(async () => container.querySelector<HTMLButtonElement>(".profile-item-diff button")!.click());
      expect(requests).toHaveLength(2);
      expect(container.querySelector(".profile-item-diff")?.textContent).toContain("Codex 主路由 · 主模型覆盖");
      expect(container.querySelector(".profile-item-diff")?.textContent).toContain("应用后使用档案值");
      expect(button.textContent).toBe("收起对比");

      await act(async () => button.click());
      expect(container.querySelector(".profile-item-diff")).toBeNull();
      expect(button.textContent).toBe("对比");
      expect(requests).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("compares a profile against another profile and reloads when the base changes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      requests.push(url);
      const baseId = new URLSearchParams(url.split("?")[1]).get("base_profile_id");
      const sameProfile = baseId === "beta";
      return Response.json({
        scope: "codex",
        profile_id: "beta",
        profile_name: "Beta",
        base_profile_id: baseId,
        base_profile_name: baseId === "alpha" ? "Alpha" : "Beta",
        changes: sameProfile ? [] : [{
          path: "primary.model_override",
          label: "Codex 主路由 · 主模型覆盖",
          current: "alpha-model",
          backup: "beta-model"
        }],
        truncated: false
      });
    }));
    const config = makeConfig();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ProfileScopeCard {...cardProps(config)} />));
      const select = container.querySelector<HTMLSelectElement>(".profile-diff-base select")!;
      expect([...select.options].map((option) => option.textContent)).toEqual(["当前运行时配置", "Alpha", "Beta"]);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
        setter.call(select, "alpha");
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const buttons = container.querySelectorAll<HTMLButtonElement>(".profile-diff-button");
      await act(async () => buttons[1].click());
      expect(requests[0]).toBe("/api/config/profiles/diff?scope=codex&profile_id=beta&base_profile_id=alpha");
      const panel = container.querySelector(".profile-item-diff")!;
      expect(panel.textContent).toContain("与档案「Alpha」的差异");
      expect(panel.textContent).toContain("基准档案");
      expect(panel.textContent).toContain("应用后使用档案值");

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
        setter.call(select, "beta");
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(requests[1]).toBe("/api/config/profiles/diff?scope=codex&profile_id=beta&base_profile_id=beta");
      expect(container.querySelector(".profile-item-diff")?.textContent).toContain("与档案「Beta」的有效配置一致。");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

function cardProps(config: PublicConfig) {
  return {
    scope: "codex" as const,
    title: "Codex 配置档案",
    description: "",
    emptyTitle: "",
    emptyDescription: "",
    config,
    profileName: "Beta",
    createMode: false,
    onCreateModeChange: () => undefined,
    selectedProfileId: "beta",
    profileState: "idle" as const,
    profileError: null,
    onProfileNameChange: () => undefined,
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
    revision: "r1",
    profile_scopes: {
      codex: {
        profiles: [
          makeProfile("codex", "Alpha", "alpha"),
          makeProfile("codex", "Beta", "beta")
        ],
        active_profile_id: "beta"
      },
      claude: { profiles: [], active_profile_id: null }
    }
  } as unknown as PublicConfig;
}

function makeProfile(
  scope: ConfigProfileScope,
  name: string,
  id: string
): PublicConfig["profiles"][number] {
  return {
    id,
    scope,
    name,
    created_at: "2026-12-30T00:00:00.000Z",
    updated_at: "2026-12-30T00:00:00.000Z",
    primary_base_url: `https://${id}.primary.example/v1`,
    primary_state_domain_id: null,
    primary_reasoning_effort: null,
    compact_base_url: `https://${id}.compact.example/v1`,
    claude_primary_base_url: null,
    claude_compact_base_url: null,
    primary_host: `${id}.primary.example`,
    compact_host: `${id}.compact.example`,
    claude_primary_host: null,
    claude_compact_host: null,
    claude_primary_model_override: null,
    claude_compact_model_override: null,
    claude_model_map: null,
    compact_upstream_mode: "split",
    claude_compact_upstream_mode: null,
    primary_upstream_protocol: "openai_responses",
    compact_upstream_protocol: "openai_responses",
    claude_primary_upstream_protocol: null,
    claude_compact_upstream_protocol: null,
    stored_api_key_count: 0
  };
}
