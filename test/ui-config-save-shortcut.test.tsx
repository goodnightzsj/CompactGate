// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { ConfigPage } from "../src/ui/config/ConfigPage.js";
import { formFromConfig } from "../src/ui/config/config-form-state.js";
import type { ConfigActions } from "../src/ui/hooks/useConfigActions.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function mountDirtyPage() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  const config = store.toPublicConfig();
  const form = { ...formFromConfig(config), primaryModelOverride: "draft-model" };
  const saveConfig = vi.fn(async () => undefined);
  const noop = () => undefined;
  const actions = {
    saveConfig,
    saveState: "idle",
    saveError: null,
    saveConflict: false,
    discardDraft: noop,
    overrideSaveConflict: noop,
    saveConfigProfile: async () => true,
    unlockCompactModel: noop,
    restoreLinkedMode: noop,
    profileError: null,
    claudeProfileError: null,
    importWorkflow: {}
  } as unknown as ConfigActions;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <ConfigPage
      config={config}
      actions={actions}
      form={form}
      configTab="model"
      displayScope="codex"
      onDisplayScopeChange={noop}
      hasPendingChanges
      linkedCompactModel=""
      onFormChange={noop}
      onConfigTabChange={noop}
    />
  ));
  return { root, store, saveConfig };
}

it("saves a dirty config draft with Cmd/Ctrl+S but ignores dialogs, chords and repeats", async () => {
  const view = await mountDirtyPage();
  try {
    const press = (init: KeyboardEventInit) => act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true, ...init }));
    });
    await press({ metaKey: true });
    expect(view.saveConfig).toHaveBeenCalledTimes(1);
    await press({ ctrlKey: true });
    expect(view.saveConfig).toHaveBeenCalledTimes(2);
    await press({ metaKey: true, altKey: true });
    await press({ metaKey: true, shiftKey: true });
    await press({ metaKey: true, repeat: true });
    expect(view.saveConfig).toHaveBeenCalledTimes(2);

    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    await press({ metaKey: true });
    expect(view.saveConfig).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => view.root.unmount());
    view.store.oauth.close();
  }
});
