// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageMode } from "../src/ui/app-types.js";
import { useDocumentTitle } from "../src/ui/hooks/useDocumentTitle.js";
import { useUnsavedChangesGuard } from "../src/ui/hooks/useUnsavedChangesGuard.js";

function Harness({ page, dirty }: { page: PageMode; dirty: boolean }) {
  useDocumentTitle(page, dirty);
  useUnsavedChangesGuard(dirty);
  return null;
}

function dispatchBeforeUnload(): boolean {
  return window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.title = "";
});

describe("unsaved draft guard", () => {
  it("marks the title and blocks unload only while drafts are dirty", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness page="config" dirty={false} />));
      expect(document.title).toBe("配置 · CompactGate");
      expect(dispatchBeforeUnload()).toBe(true);

      await act(async () => root.render(<Harness page="config" dirty />));
      expect(document.title).toBe("● 未保存 · 配置 · CompactGate");
      expect(dispatchBeforeUnload()).toBe(false);

      // The marker follows the user to other pages until the draft is saved.
      await act(async () => root.render(<Harness page="logs" dirty />));
      expect(document.title).toBe("● 未保存 · 日志 · CompactGate");

      await act(async () => root.render(<Harness page="logs" dirty={false} />));
      expect(document.title).toBe("日志 · CompactGate");
      expect(dispatchBeforeUnload()).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("removes the unload listener on unmount", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Harness page="config" dirty />));
    expect(dispatchBeforeUnload()).toBe(false);
    await act(async () => root.unmount());
    expect(dispatchBeforeUnload()).toBe(true);
  });
});
