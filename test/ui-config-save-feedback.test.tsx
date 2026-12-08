// @vitest-environment jsdom
import path from "node:path";
import { act, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { isFormDirty } from "../src/ui/config/config-form-state.js";
import { ConfigPage } from "../src/ui/config/ConfigPage.js";
import { useConfigActions } from "../src/ui/hooks/useConfigActions.js";
import { useStudioBootstrap } from "../src/ui/hooks/useStudioBootstrap.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

for (const scope of ["codex", "claude"] as const) {
for (const operation of ["save", "update", "apply"] as const) {
it.each(["profile-first", "global-first", "conflict-first"] as const)(`keeps the whole-config failure visible for ${scope} ${operation}: %s`, async order => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  await store.saveProfile(scope, "Active", {});
  const id = store.toPublicConfig().profile_scopes[scope].profiles[0].id;
  await store.applyProfile(scope, id);
  let resolveProfile!: (response: Response) => void;
  const delayedProfile = new Promise<Response>(resolve => { resolveProfile = resolve; });
  let committedProfile!: Promise<unknown>;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/health") return Response.json({ time: "synthetic" });
    if (url === "/api/oauth/accounts") return Response.json({ accounts: [] });
    if (url === "/api/config" && init?.method === "PATCH") {
      return Response.json({ error: order === "conflict-first" ? "superseded revision" : "Synthetic whole-config persistence failure" }, { status: 503 });
    }
    if (url === "/api/config") return Response.json(store.toPublicConfig());
    if (url === "/api/config/profiles" || url === "/api/config/profiles/apply") {
      const body = JSON.parse(String(init?.body));
      committedProfile = operation === "apply" ? store.applyProfile(body.scope, body.profile_id)
        : operation === "save" ? store.saveProfile(body.scope, body.name, body.config, body.revision)
          : store.updateProfile(body.scope, body.profile_id, body.name, body.config, body.revision);
      await committedProfile;
      return delayedProfile;
    }
    throw new Error(`Unexpected ${url}`);
  });
  let state!: ReturnType<typeof useStudioBootstrap>;
  let actions!: ReturnType<typeof useConfigActions>;
  function Harness() {
    state = useStudioBootstrap("config");
    actions = useConfigActions({ ...state, linkedCompactModel: "synthetic", refreshHealthAfterWrite: async () => {} });
    return <ConfigPage actions={actions} config={state.config} form={state.form} configTab="profiles"
      displayScope={scope} onDisplayScopeChange={() => {}}
      hasPendingChanges={Boolean(state.config && isFormDirty(state.config, state.form))}
      linkedCompactModel="synthetic" onFormChange={state.setForm} onConfigTabChange={() => {}} />;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => state.setForm(form => scope === "codex"
      ? { ...form, primaryModelOverride: "saved-model", loggingKeepRecent: 333 }
      : { ...form, claudeModelMap: { ...form.claudeModelMap, default: "saved-model" }, loggingKeepRecent: 333 }));
    await act(async () => {
      if (operation === "update") host.querySelector<HTMLButtonElement>(`.profile-card-${scope} .profile-save-button`)!.click();
      else if (operation === "save") void actions.saveConfigProfile(scope, "Active");
      else void actions.applySelectedProfile(scope, id);
      await committedProfile;
    });
    if (order === "profile-first") await act(async () => resolveProfile(Response.json(store.toPublicConfig())));
    const globalSave = host.querySelector<HTMLButtonElement>(".config-save-actions .btn-primary")!;
    expect(globalSave.disabled).toBe(false);
    await act(async () => globalSave.click());
    expect(actions.saveState).toBe("error");
    const error = order === "conflict-first" ? "superseded revision" : "Synthetic whole-config persistence failure";
    expect(host.querySelector(".config-save-error")?.textContent).toContain(error);
    if (order !== "profile-first") await act(async () => resolveProfile(Response.json(store.toPublicConfig())));
    expect(store.toPublicConfig().logging.keep_recent).toBe(200);
    expect(state.form.loggingKeepRecent).toBe(333);
    expect(isFormDirty(state.config!, state.form)).toBe(true);
    expect.soft(actions.saveError).toBe(error);
    expect.soft(actions.saveConflict).toBe(order === "conflict-first");
    expect.soft(host.querySelector(".config-save-error")?.textContent).toContain(error);
    expect.soft(host.querySelector(".config-save-copy strong")?.textContent).not.toBe("刚刚保存");
    expect.soft(host.querySelector(".config-save-actions .btn-primary")?.textContent).not.toBe("已保存并应用");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    store.oauth.close();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
}
}

it.each(["late-import", "earlier-save", "old-timer"])("preserves whole-config feedback ownership: %s", async scenario => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  let resolvePending!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { resolvePending = resolve; });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/health") return Response.json({ time: "synthetic" });
    if (url === "/api/config/import") return scenario === "late-import" ? delayed : Response.json(store.toPublicConfig());
    if (init?.method === "PATCH") {
      if (scenario === "earlier-save") return delayed;
      if (scenario === "late-import") return Response.json({ error: "superseded revision" }, { status: 409 });
    }
    return Response.json(store.toPublicConfig());
  });
  let state!: ReturnType<typeof useStudioBootstrap>;
  let actions!: ReturnType<typeof useConfigActions>;
  function Harness() {
    state = useStudioBootstrap("config");
    actions = useConfigActions({ ...state, linkedCompactModel: "fixture", refreshHealthAfterWrite: async () => {} });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const event = { preventDefault() {} } as FormEvent;
  try {
    await act(async () => root.render(<Harness />));
    if (scenario === "old-timer") {
      await act(async () => actions.saveConfig(event));
      await act(async () => vi.advanceTimersByTime(1000));
      await act(async () => actions.saveConfig(event));
      await act(async () => vi.advanceTimersByTime(400));
      expect(actions.saveState).toBe("saved");
      await act(async () => vi.advanceTimersByTime(1000));
      expect(actions.saveState).toBe("idle");
    } else {
      let pending!: Promise<void>;
      await act(async () => { pending = scenario === "late-import" ? actions.importConfig({}) : actions.saveConfig(event); });
      await act(async () => scenario === "late-import" ? actions.saveConfig(event) : actions.importConfig({}));
      await act(async () => {
        resolvePending(scenario === "late-import" ? Response.json(store.toPublicConfig())
          : Response.json({ error: "superseded revision" }, { status: 409 }));
        await pending;
      });
      expect(actions.saveState).toBe(scenario === "late-import" ? "error" : "idle");
      expect(actions.saveError).toBe(scenario === "late-import" ? "superseded revision" : null);
      expect(actions.saveConflict).toBe(scenario === "late-import");
    }
  } finally {
    await act(async () => root.unmount());
    store.oauth.close();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
