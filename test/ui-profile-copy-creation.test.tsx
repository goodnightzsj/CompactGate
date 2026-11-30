// @vitest-environment jsdom
import path from "node:path";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { ProfileScopeCard } from "../src/ui/config/ProfileScopeCard.js";
import { useConfigActions } from "../src/ui/hooks/useConfigActions.js";
import { useStudioBootstrap } from "../src/ui/hooks/useStudioBootstrap.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

const stores: ConfigStore[] = [];
let root: Root | undefined;
let host: HTMLDivElement;
let state: ReturnType<typeof useStudioBootstrap>;
let actions: ReturnType<typeof useConfigActions>;

function Harness() {
  state = useStudioBootstrap("config");
  actions = useConfigActions({ ...state, linkedCompactModel: "synthetic", refreshHealthAfterWrite: async () => {} });
  return <>{(["codex", "claude"] as const).map(scope => <ProfileScopeCard key={scope} scope={scope}
    config={state.config} title={scope} description="" emptyTitle="" emptyDescription=""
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
    onCreateProfileForOtherScope={() => {}} onDeleteProfile={actions.requestDeleteSelectedProfile} />)}</>;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  for (const store of stores.splice(0)) store.oauth.close();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

for (const scope of ["codex", "claude"] as const) {
  for (const draft of [null, "", "New draft"]) {
    const creating = draft !== null;
    it.each(["Alpha", "Beta"])(`${scope} duplicate creation draft=${String(draft)} source=%s selects the saved copy when no later interaction occurs`, async source => {
      const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
      stores.push(store);
      await store.saveProfile(scope, "Alpha", {});
      await store.saveProfile(scope, "Beta", {});
      const [alpha] = store.toPublicConfig().profile_scopes[scope].profiles;
      await store.applyProfile(scope, alpha.id);
      const original = store.toPublicConfig();
      let savedId = "";
      let savedName = "";
      let complete!: () => void;
      const completed = new Promise<void>(resolve => { complete = resolve; });
      vi.useFakeTimers();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/config") return Response.json(original);
        if (url === "/api/health") return Response.json({ time: "synthetic" });
        if (url !== "/api/config/profiles/duplicate") throw new Error(`Unexpected ${url}`);
        const body = JSON.parse(String(init?.body));
        await store.duplicateProfile(body.scope, body.profile_id, body.name);
        const latest = store.toPublicConfig();
        const copy = latest.profile_scopes[scope].profiles.at(-1)!;
        savedId = copy.id;
        savedName = copy.name;
        complete();
        return Response.json(latest);
      }));
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => root!.render(<StrictMode><Harness /></StrictMode>));
      const panel = host.querySelector<HTMLElement>(`.profile-card-${scope}`)!;
      if (creating) {
        await act(async () => panel.querySelector<HTMLButtonElement>(".profile-new-button")!.click());
        await act(async () => {
          const input = panel.querySelector<HTMLInputElement>("input")!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, draft);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      const article = [...panel.querySelectorAll("article")].find(item => item.querySelector("strong")?.textContent === source)!;
      await act(async () => article.querySelector<HTMLElement>("summary")!.click());
      const button = [...article.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "复制档案")!;
      expect(button.disabled).toBe(false);
      await act(async () => { button.click(); await completed; });
      expect(state.config?.profile_scopes[scope].profiles).toHaveLength(3);
      const selectedId = scope === "codex" ? actions.selectedProfileId : actions.selectedClaudeProfileId;
      const selectedName = panel.querySelector('.profile-item-main[aria-pressed="true"] strong')?.textContent;
      const inputName = panel.querySelector<HTMLInputElement>("input")!.value;
      const oldName = store.toPublicConfig().profile_scopes[scope].profiles.find(profile => profile.id === alpha.id)?.name;
      const createMode = scope === "codex" ? actions.profileCreateMode : actions.claudeProfileCreateMode;
      expect(oldName).toBe("Alpha");
      expect(savedName).toBe(`${source} copy`);
      expect(selectedId).toBe(savedId);
      expect(selectedName).toBe(savedName);
      expect(inputName).toBe(savedName);
      expect(createMode).toBe(false);
    });
  }
}
