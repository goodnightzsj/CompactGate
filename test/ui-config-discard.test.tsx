// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSaveBar } from "../src/ui/config/ConfigSaveBar.js";
import type { PublicConfig } from "../src/shared/types.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function renderBar(hasPendingChanges: boolean, onDiscardDraft?: () => void) {
  return (
    <ConfigSaveBar
      config={{
        revision: "rev-1",
        profile_scopes: {
          codex: { profiles: [], active_profile_id: null },
          claude: { profiles: [], active_profile_id: null }
        }
      } as unknown as PublicConfig}
      saveState="idle"
      saveError={null}
      saveConflict={false}
      hasPendingChanges={hasPendingChanges}
      profileErrors={{ codex: null, claude: null }}
      onSaveConfig={() => undefined}
      onDiscardDraft={onDiscardDraft}
      onOverrideSaveConflict={() => undefined}
      onSaveProfileAsNew={() => Promise.resolve(true)}
    />
  );
}

describe("discard draft confirmation", () => {
  it("asks for confirmation before restoring the saved configuration", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onDiscardDraft = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(renderBar(true, onDiscardDraft)));
      const discard = container.querySelector<HTMLButtonElement>(".config-save-discard")!;
      expect(discard.textContent).toBe("放弃更改");
      expect(discard.disabled).toBe(false);
      expect(container.querySelector(".config-save-discard-confirm")).toBeNull();

      await act(async () => { discard.click(); });
      const confirm = container.querySelector(".config-save-discard-confirm")!;
      expect(confirm).not.toBeNull();
      expect(confirm.getAttribute("role")).toBe("alert");
      expect(confirm.textContent).toContain("恢复为已保存配置");
      expect(onDiscardDraft).not.toHaveBeenCalled();

      const cancel = [...confirm.querySelectorAll("button")].find((button) => button.textContent === "取消")!;
      await act(async () => { cancel.click(); });
      expect(container.querySelector(".config-save-discard-confirm")).toBeNull();
      expect(onDiscardDraft).not.toHaveBeenCalled();

      await act(async () => { discard.click(); });
      const confirmAgain = [...container.querySelectorAll<HTMLButtonElement>(".config-save-discard-confirm button")]
        .find((button) => button.textContent === "确认放弃更改")!;
      await act(async () => { confirmAgain.click(); });
      expect(onDiscardDraft).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".config-save-discard-confirm")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("disables the action while there is nothing to discard and hides it when omitted", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(renderBar(false, () => undefined)));
      expect(container.querySelector<HTMLButtonElement>(".config-save-discard")!.disabled).toBe(true);
      await act(async () => root.render(renderBar(true)));
      expect(container.querySelector(".config-save-discard")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
