// @vitest-environment jsdom
import path from "node:path";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { ConfigPage } from "../src/ui/config/ConfigPage.js";
import type { ConfigTab } from "../src/ui/config/types.js";
import { useConfigActions } from "../src/ui/hooks/useConfigActions.js";
import { useStudioBootstrap } from "../src/ui/hooks/useStudioBootstrap.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

it("confirms a cross-client copy against the revision whose addresses were shown", async () => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  await store.saveProfile("codex", "Source", { primary: { base_url: "https://old.invalid" } });
  const preview = store.toPublicConfig();
  let submitted: unknown;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/config") return Response.json(preview);
    if (url === "/api/health" || url === "/api/oauth/accounts") return Response.json({ accounts: [] });
    if (url !== "/api/config/profiles/duplicate") throw new Error(`Unexpected ${url}`);
    submitted = JSON.parse(String(init?.body));
    return Response.json({ error: "superseded revision" }, { status: 409 });
  });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  let state!: ReturnType<typeof useStudioBootstrap>;
  function Harness() {
    state = useStudioBootstrap("config");
    const actions = useConfigActions({ ...state, linkedCompactModel: "", refreshHealthAfterWrite: async () => {} });
    return <ConfigPage actions={actions} config={state.config} form={state.form} configTab="profiles" displayScope="all"
      onDisplayScopeChange={() => {}} hasPendingChanges={false} linkedCompactModel="" onFormChange={state.setForm} onConfigTabChange={() => {}} />;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent === label)!;
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => button("创建为 Claude 档案").click());
    await store.updateProfile("codex", preview.profiles[0].id, undefined, { primary: { base_url: "https://new.invalid" } });
    await act(async () => state.applyRemoteConfig(store.toPublicConfig()));
    expect(host.querySelector("dialog")?.textContent).toContain("https://old.invalid");
    await act(async () => button("创建 Claude 档案").click());
    expect(submitted).toMatchObject({ profile_id: preview.profiles[0].id, revision: preview.revision });
    expect(host.querySelector("dialog")?.textContent).toContain("重新");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    store.oauth.close(); vi.unstubAllGlobals();
  }
});

for (const scope of ["codex", "claude"] as const) {
  it.each(["none", "model", "page"] as const)(`preserves ${scope} new-profile intent after navigation=%s`, async navigate => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await store.saveProfile(scope, "Live original", {});
    const original = store.toPublicConfig().profile_scopes[scope].profiles[0];
    await store.applyProfile(scope, original.id);
    const before = store.toPublicConfig();
    const writes: Promise<unknown>[] = [];
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/config") return Response.json(store.toPublicConfig());
      if (url === "/api/health") return Response.json({ time: "synthetic" });
      if (url === "/api/oauth/accounts") return Response.json({ accounts: [] });
      if (url === "/api/config/profiles") {
        const body = JSON.parse(String(init?.body));
        const write = init?.method === "PATCH"
          ? store.updateProfile(body.scope, body.profile_id, body.name, body.config, body.revision)
          : store.saveProfile(body.scope, body.name, body.config, body.revision);
        writes.push(write);
        await write;
        return Response.json(store.toPublicConfig());
      }
      throw new Error(`Unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    let state!: ReturnType<typeof useStudioBootstrap>;
    function Harness({ visible = true }: { visible?: boolean }) {
      state = useStudioBootstrap("config");
      const actions = useConfigActions({ ...state, linkedCompactModel: "synthetic", refreshHealthAfterWrite: async () => {} });
      const [tab, setTab] = useState<ConfigTab>("profiles");
      return visible ? <ConfigPage actions={actions} config={state.config} form={state.form} configTab={tab}
        displayScope={scope} onDisplayScopeChange={() => {}} hasPendingChanges linkedCompactModel="synthetic"
        onFormChange={state.setForm} onConfigTabChange={setTab} /> : null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<Harness />));
      const panel = () => host.querySelector<HTMLElement>(`.profile-card-${scope}`)!;
      await act(async () => panel().querySelector<HTMLButtonElement>(".profile-new-button")!.click());
      await act(async () => {
        const input = panel().querySelector<HTMLInputElement>(`#${scope}-profile-name`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "New work");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(panel().querySelector(".profile-save-button")!.textContent).toContain("为新档案");
      if (navigate === "model") await act(async () => host.querySelector<HTMLButtonElement>("#config-tab-model")!.click());
      if (navigate === "page") await act(async () => root.render(<Harness visible={false} />));
      await act(async () => state.setForm(form => scope === "codex"
        ? { ...form, primaryModelOverride: "new-work-model" }
        : { ...form, claudeModelMap: { ...form.claudeModelMap, default: "new-work-model" } }));
      if (navigate === "model") await act(async () => host.querySelector<HTMLButtonElement>("#config-tab-profiles")!.click());
      if (navigate === "page") await act(async () => root.render(<Harness />));
      expect(panel().querySelector<HTMLInputElement>(`#${scope}-profile-name`)!.value).toBe("New work");
      expect(panel().querySelector(".profile-save-button")!.textContent).toContain("为新档案");
      await act(async () => {
        panel().querySelector<HTMLButtonElement>(".profile-save-button")!.click();
        await Promise.all(writes);
      });
      const after = store.toPublicConfig();
      expect(fetcher.mock.calls.find(([url]) => url === "/api/config/profiles")?.[1]?.method).toBe("POST");
      expect(panel().querySelector(".profile-save-button")!.textContent).not.toContain("为新档案");
      expect(after.profile_scopes[scope].profiles).toHaveLength(2);
      expect(after.profile_scopes[scope].profiles.find(profile => profile.id === original.id)?.name).toBe("Live original");
      expect(scope === "codex" ? after.primary.model_override : after.claude.primary.model_override)
        .toBe(scope === "codex" ? before.primary.model_override : before.claude.primary.model_override);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      store.oauth.close();
      vi.unstubAllGlobals();
    }
  });
}
