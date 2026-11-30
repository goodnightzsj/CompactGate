// @vitest-environment jsdom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import type { ConfigProfileScope } from "../src/shared/types.js";
import { ProfileScopeCard } from "../src/ui/config/ProfileScopeCard.js";
import { useConfigActions } from "../src/ui/hooks/useConfigActions.js";
import { useStudioBootstrap } from "../src/ui/hooks/useStudioBootstrap.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

async function setup(scope: ConfigProfileScope, duplicate: boolean) {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  await store.saveProfile(scope, "Synthetic A", {});
  await store.saveProfile(scope, "Synthetic B", {});
  const exported = store.get();
  const profiles = exported.profile_scopes![scope]!.profiles!;
  if (duplicate) profiles[1].name = profiles[0].name;
  await store.importConfig(exported);
  await store.applyProfile(scope, profiles[1].id);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pendingWrites: Promise<unknown>[] = [];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/health") return Response.json({ time: "synthetic" });
    if (url === "/api/config") return Response.json(store.toPublicConfig());
    if (url === "/api/config/profiles" && init?.method === "PATCH") {
      const sent = JSON.parse(String(init.body));
      const write = store.updateProfile(sent.scope, sent.profile_id, sent.name, sent.config, sent.revision);
      pendingWrites.push(write);
      await write;
      return Response.json(store.toPublicConfig());
    }
    throw new Error(`Unexpected ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  let state!: ReturnType<typeof useStudioBootstrap>;
  let actions!: ReturnType<typeof useConfigActions>;
  function Harness() {
    state = useStudioBootstrap("config");
    actions = useConfigActions({ ...state, linkedCompactModel: "synthetic", refreshHealthAfterWrite: async () => {} });
    return <ProfileScopeCard scope={scope} config={state.config} title={scope} description="" emptyTitle="" emptyDescription=""
      profileName={scope === "codex" ? actions.profileName : actions.claudeProfileName}
      createMode={scope === "codex" ? actions.profileCreateMode : actions.claudeProfileCreateMode}
      onCreateModeChange={actions.setProfileCreateMode}
      selectedProfileId={scope === "codex" ? actions.selectedProfileId : actions.selectedClaudeProfileId}
      profileState={scope === "codex" ? actions.profileState : actions.claudeProfileState}
      profileError={scope === "codex" ? actions.profileError : actions.claudeProfileError}
      onProfileNameChange={scope === "codex" ? actions.setProfileName : actions.setClaudeProfileName}
      onSelectedProfileChange={actions.selectConfigProfile} onSaveProfile={actions.saveConfigProfile}
      onApplyProfile={actions.applySelectedProfile} onUpdateProfile={actions.updateSelectedProfile}
      onReorderProfiles={actions.reorderProfiles} onDuplicateProfile={actions.duplicateSelectedProfile}
      onCreateProfileForOtherScope={() => {}} onDeleteProfile={actions.requestDeleteSelectedProfile} />;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Harness />));
  await act(async () => state.setForm(current => scope === "codex"
    ? { ...current, primaryModelOverride: "synthetic-new-model" }
    : { ...current, claudeModelMap: { ...current.claudeModelMap, default: "synthetic-new-model" } }));
  return { store, fetcher, host, pendingWrites,
    rename: (name: string) => (scope === "codex" ? actions.setProfileName : actions.setClaudeProfileName)(name),
    async cleanup() { await act(async () => root.unmount()); host.remove(); store.oauth.close(); vi.unstubAllGlobals(); } };
}

it.each(["codex", "claude"] as const)("saves unchanged imported duplicate name by main %s profile button", async scope => {
  const ctx = await setup(scope, true);
  try {
    await act(async () => { ctx.host.querySelector<HTMLButtonElement>(".profile-save-button")!.click(); await Promise.all(ctx.pendingWrites); });
    expect(ctx.host.querySelector('[role="alert"]')!.textContent).not.toContain("已存在名为");
    expect(ctx.fetcher.mock.calls.some(([url, init]) => url === "/api/config/profiles" && init?.method === "PATCH")).toBe(true);
    const saved = ctx.store.get();
    expect((scope === "codex" ? saved.primary : saved.claude!.primary).model_override).toBe("synthetic-new-model");
  } finally { await ctx.cleanup(); }
});

it.each(["codex", "claude"] as const)("saves distinct imported name with the same main %s profile button", async scope => {
  const ctx = await setup(scope, false);
  try {
    await act(async () => { ctx.host.querySelector<HTMLButtonElement>(".profile-save-button")!.click(); await Promise.all(ctx.pendingWrites); });
    expect(ctx.host.querySelector('[role="alert"]')!.textContent).not.toContain("已存在名为");
    const saved = ctx.store.get();
    expect((scope === "codex" ? saved.primary : saved.claude!.primary).model_override).toBe("synthetic-new-model");
  } finally { await ctx.cleanup(); }
});

it("saves the same duplicate-name profile through its more-menu action", async () => {
  const ctx = await setup("codex", true);
  try {
    const card = [...ctx.host.querySelectorAll(".profile-item")].find(node => node.classList.contains("is-selected"))!;
    await act(async () => { card.querySelector<HTMLButtonElement>(".profile-secondary-actions button")!.click(); await Promise.all(ctx.pendingWrites); });
    expect(ctx.store.get().primary.model_override).toBe("synthetic-new-model");
  } finally { await ctx.cleanup(); }
});

it.each(["codex", "claude"] as const)("still rejects renaming a %s profile to another profile's name", async scope => {
  const ctx = await setup(scope, false);
  try {
    const revision = ctx.store.revision;
    await act(async () => ctx.rename("Synthetic A"));
    await act(async () => ctx.host.querySelector<HTMLButtonElement>(".profile-save-button")!.click());
    expect(ctx.host.querySelector('[role="alert"]')!.textContent).toContain("已存在名为");
    expect(ctx.fetcher.mock.calls.some(([url, init]) => url === "/api/config/profiles" && init?.method === "PATCH")).toBe(false);
    expect(ctx.store.revision).toBe(revision);
  } finally { await ctx.cleanup(); }
});
