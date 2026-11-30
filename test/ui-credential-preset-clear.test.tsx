// @vitest-environment jsdom
import path from "node:path";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { resolveRouteCredential } from "../src/server/credentials.js";
import { RouteConfigPanel } from "../src/ui/config/RouteConfigPanel.js";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each((["primary", "compact", "claude_primary"] as const).flatMap(kind => [false, true].flatMap(currentHasDirect => [false, true].map(selectedHasDirect => ({ kind, currentHasDirect, selectedHasDirect })))))(
  "permits clearing a selected credential preset for $kind, initial direct=$currentHasDirect / selected direct=$selectedHasDirect", async ({ kind, currentHasDirect, selectedHasDirect }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accounts: [] })));
    vi.stubEnv("COMPACTGATE_TEST_PRESET_KEY", "synthetic-environment-value");
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "config.json"));
    const routePatch = (value: unknown) => kind === "claude_primary" ? { claude: { primary: value } } : { [kind]: value };
    await store.patch(routePatch({ base_url: "https://selected.invalid/v1", api_key: selectedHasDirect ? "synthetic-selected-secret" : "", api_key_env: "COMPACTGATE_TEST_PRESET_KEY" }));
    await store.patch(routePatch({ base_url: "https://current.invalid/v1", api_key: currentHasDirect ? "synthetic-current-secret" : "", api_key_env: "" }));
    const config = store.toPublicConfig();
    let observed = formFromConfig(config);
    const title = kind === "primary" ? "Codex 主路由" : kind === "compact" ? "Codex 压缩路由" : "Claude 主路由";
    function Harness() {
      const [form, setForm] = useState(observed);
      observed = form;
      return <RouteConfigPanel config={config} form={form} onFormChange={setForm} onManageOAuth={() => {}}
        scope={kind === "claude_primary" ? "claude" : "codex"} />;
    }
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<Harness />));
      const section = host.querySelector<HTMLElement>(`section[aria-label="${title}"]`)!;
      await act(async () => section.querySelector<HTMLInputElement>('input[role="combobox"]')!.focus());
      const option = [...document.querySelectorAll<HTMLButtonElement>('.route-url-suggestion')]
        .find(button => button.textContent?.includes("https://selected.invalid/v1"))!;
      await act(async () => option.click());
      expect(resolveRouteCredential(kind, applyDraftToConfigExport(store.get(), observed)).apiKey).toBe(selectedHasDirect ? "synthetic-selected-secret" : "synthetic-environment-value");
      const clear = [...section.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "清空已保存密钥");
      expect(section.querySelector<HTMLInputElement>('input[type="password"]')!.placeholder)
        .toBe(selectedHasDirect ? "输入新值以覆盖已保存密钥" : "sk-...");
      if (!selectedHasDirect) {
        expect(clear).toBeUndefined();
        return;
      }
      expect(clear, "Selecting a stored credential must expose its clear action before saving").toBeDefined();
      await act(async () => clear!.click());
      const cancel = [...section.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "取消清空")!;
      await act(async () => cancel.click());
      expect(resolveRouteCredential(kind, applyDraftToConfigExport(store.get(), observed)).apiKey).toBe("synthetic-selected-secret");
      await act(async () => clear!.click());
      const exported = applyDraftToConfigExport(store.get(), observed);
      await store.patch(JSON.parse(JSON.stringify(formToPatch(observed))));
      expect(resolveRouteCredential(kind, exported).apiKey).toBe("synthetic-environment-value");
      expect(resolveRouteCredential(kind, store.get()).apiKey).toBe("synthetic-environment-value");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      store.oauth.close();
    }
  }
);
