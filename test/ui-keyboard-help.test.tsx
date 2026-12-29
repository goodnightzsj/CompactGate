// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { KeyboardHelpDialog, keyboardShortcutGroups } from "../src/ui/shared/KeyboardHelpDialog.js";
import { buildStudioCommands } from "../src/ui/shared/studio-commands.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lists the global, config and log page shortcuts", () => {
  const groups = keyboardShortcutGroups("⌘K", "⌘S");
  expect(groups.map((group) => group.title)).toEqual(["全局", "配置页", "请求日志"]);
  expect(groups[0].items).toEqual([
    { keys: ["⌘K"], label: "打开或关闭命令面板" },
    { keys: ["?"], label: "显示或关闭快捷键" },
    { keys: ["Esc"], label: "关闭对话框" }
  ]);
  expect(groups[1].items).toEqual([{ keys: ["⌘S"], label: "保存未保存的配置草稿" }]);
  expect(groups[2].items.map((item) => item.keys.join(" "))).toEqual(["J K", "Enter 空格", "Esc", "/", "P"]);
  expect(groups[2].items.find((item) => item.keys.join(" ") === "P")?.label).toBe("暂停或恢复实时日志");
});

it("renders an accessible dialog that closes via button, Escape and backdrop", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onClose = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<KeyboardHelpDialog open onClose={onClose} />); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
    expect(dialog.textContent).toContain("键盘快捷键");
    expect(dialog.textContent).toContain("在可见请求行之间移动焦点");
    expect(dialog.textContent).toContain("聚焦搜索框");

    const closeButton = dialog.querySelector<HTMLButtonElement>("button")!;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(document.activeElement).toBe(closeButton);
    await act(async () => { closeButton.click(); });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    const backdrop = dialog.parentElement!;
    await act(async () => { backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(3);
    await act(async () => { dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders nothing while closed and is reachable from the command palette", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => { root.render(<KeyboardHelpDialog open={false} onClose={() => undefined} />); });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());

  const onShowShortcuts = vi.fn();
  const commands = buildStudioCommands({
    onNavigate: () => undefined,
    onClose: () => undefined,
    health: null,
    themeMode: "auto",
    onThemeModeChange: () => undefined,
    onShowShortcuts
  });
  const command = commands.find((item) => item.id === "show-shortcuts")!;
  expect(command.label).toBe("查看键盘快捷键");
  expect(command.hint).toBe("?");
  command.run();
  expect(onShowShortcuts).toHaveBeenCalledTimes(1);
});
