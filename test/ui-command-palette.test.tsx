// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { CommandPalette, type CommandPaletteCommand } from "../src/ui/shared/CommandPalette.js";
import { buildLogSearchCommand, buildOpenRequestCommand, buildSavedLogViewCommands, buildStudioCommands, commandPaletteShortcutLabel, isCommandPaletteShortcut, isConfigSaveShortcut, saveShortcutLabel } from "../src/ui/shared/studio-commands.js";
import { createLogSavedView } from "../src/ui/logs/log-views.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";

afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

async function mountPalette(commands: CommandPaletteCommand[], onClose = vi.fn()) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<CommandPalette open onClose={onClose} commands={commands} />));
  const input = document.body.querySelector<HTMLInputElement>(".command-input")!;
  return { root, input, onClose };
}

function press(input: HTMLInputElement, key: string) {
  input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

it("filters commands, moves with arrows and runs the active command on Enter", async () => {
  const runA = vi.fn();
  const runB = vi.fn();
  const { root, input, onClose } = await mountPalette([
    { id: "a", label: "前往日志", group: "导航", run: runA },
    { id: "b", label: "复制 OpenAI 端点", group: "操作", keywords: "openai copy", run: runB }
  ]);
  try {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "openai");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const options = [...document.body.querySelectorAll<HTMLButtonElement>(".command-option")];
    expect(options.map((option) => option.textContent)).toEqual(["复制 OpenAI 端点"]);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    await act(async () => press(input, "Enter"));
    expect(runB).toHaveBeenCalledOnce();
    expect(runA).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows returned feedback without closing and closes on Escape", async () => {
  const { root, input, onClose } = await mountPalette([
    { id: "copy", label: "复制端点", group: "操作", run: () => "已复制 http://127.0.0.1:7865/v1" }
  ]);
  try {
    await act(async () => press(input, "Enter"));
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.querySelector(".command-feedback")?.textContent).toBe("已复制 http://127.0.0.1:7865/v1");
    await act(async () => press(input, "Escape"));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows an empty state when nothing matches", async () => {
  const { root, input } = await mountPalette([{ id: "a", label: "前往日志", group: "导航", run: () => undefined }]);
  try {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "zzz");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.querySelector(".command-empty")?.textContent).toBe("没有匹配的命令");
  } finally {
    await act(async () => root.unmount());
  }
});

it("builds query-dependent commands for saved log views", () => {
  const view = createLogSavedView("慢请求", {
    route: "all",
    status: "all",
    host: ALL_HOSTS_FILTER,
    search: "",
    minDurationMs: 5000
  }, 1);
  const onApply = vi.fn();
  const all = buildSavedLogViewCommands([view], onApply);
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({
    id: `log-view-${view.id}`,
    label: "日志视图：慢请求",
    group: "日志视图"
  });
  expect(all[0].hint).toContain("耗时 ≥ 5");
  all[0].run();
  expect(onApply).toHaveBeenCalledWith(view);
  expect(buildSavedLogViewCommands([view], onApply, "慢请求")).toHaveLength(1);
  expect(buildSavedLogViewCommands([view], onApply, "耗时 5")).toHaveLength(1);
  expect(buildSavedLogViewCommands([view], onApply, "错误")).toHaveLength(0);
});

it("appends a query-dependent log search command and runs it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onSearch = vi.fn();
  const onClose = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <CommandPalette
        open
        onClose={onClose}
        commands={[{ id: "a", label: "前往日志", group: "导航", run: () => undefined }]}
        extraCommands={(query) => {
          const command = buildLogSearchCommand(query, onSearch);
          return command ? [command] : [];
        }}
      />
    ));
    const input = document.body.querySelector<HTMLInputElement>(".command-input")!;
    expect(document.body.querySelectorAll(".command-option")).toHaveLength(1);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, " timeout ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const options = [...document.body.querySelectorAll<HTMLButtonElement>(".command-option")];
    expect(options).toHaveLength(1);
    expect(options[0].querySelector(".command-option-label")?.textContent).toBe("在日志中搜索“timeout”");
    expect(document.body.querySelector(".command-group-label")?.textContent).toBe("搜索");
    await act(async () => press(input, "Enter"));
    expect(onSearch).toHaveBeenCalledWith("timeout");
    expect(onClose).toHaveBeenCalledOnce();
    expect(buildLogSearchCommand("   ", onSearch)).toBeNull();
    buildLogSearchCommand(" 500 ", onSearch)!.run();
    expect(onSearch).toHaveBeenLastCalledWith("500");
  } finally {
    await act(async () => root.unmount());
  }
});

it("builds navigation, config tabs, refresh, theme, export and endpoint commands", () => {
  const navigate = vi.fn();
  const navigateTab = vi.fn();
  const onClose = vi.fn();
  const theme = vi.fn();
  const refreshHealth = vi.fn();
  const refreshLogs = vi.fn();
  const toggleLiveLogs = vi.fn();
  const openErrorLogs = vi.fn();
  const commands = buildStudioCommands({
    onNavigate: navigate,
    onNavigateConfigTab: navigateTab,
    onClose,
    health: { listen: "127.0.0.1:7865" } as never,
    themeMode: "auto",
    onThemeModeChange: theme,
    onExport: () => undefined,
    onRefreshHealth: refreshHealth,
    onRefreshLogs: refreshLogs,
    onToggleLiveLogs: toggleLiveLogs,
    onOpenErrorLogs: openErrorLogs
  });
  const labels = commands.map((command) => command.label);
  expect(labels).toEqual(expect.arrayContaining([
    "前往总览", "前往日志", "前往配置", "前往健康",
    "前往配置·档案", "前往配置·连接与路由", "前往配置·模型", "前往配置·搜索回退", "前往配置·日志存储", "前往配置·备份与迁移",
    "主题：浅色", "主题：深色", "主题：自动", "导出配置", "刷新健康状态", "刷新日志", "暂停实时日志", "查看错误日志",
    "复制 OpenAI 端点", "复制 Claude 端点"
  ]));
  expect(commands.find((command) => command.id === "toggle-live-logs")?.hint).toBe("实时插入");
  commands.find((command) => command.id === "page-logs")!.run();
  expect(navigate).toHaveBeenCalledWith("logs");
  expect(onClose).toHaveBeenCalled();
  commands.find((command) => command.id === "config-tab-model")!.run();
  expect(navigateTab).toHaveBeenCalledWith("model");
  commands.find((command) => command.id === "theme-dark")!.run();
  expect(theme).toHaveBeenCalledWith("dark");
  commands.find((command) => command.id === "refresh-health")!.run();
  commands.find((command) => command.id === "refresh-logs")!.run();
  commands.find((command) => command.id === "toggle-live-logs")!.run();
  expect(refreshHealth).toHaveBeenCalledOnce();
  expect(refreshLogs).toHaveBeenCalledOnce();
  expect(toggleLiveLogs).toHaveBeenCalledOnce();
  const closeCalls = onClose.mock.calls.length;
  commands.find((command) => command.id === "open-error-logs")!.run();
  expect(openErrorLogs).toHaveBeenCalledOnce();
  expect(onClose.mock.calls.length).toBe(closeCalls + 1);
  expect(commands.find((command) => command.id === "theme-auto")?.hint).toBe("当前");

  const pausedCommands = buildStudioCommands({
    onNavigate: () => undefined,
    onClose: () => undefined,
    health: null,
    themeMode: "auto",
    onThemeModeChange: () => undefined,
    onToggleLiveLogs: () => undefined,
    logsLivePaused: true,
    pausedLogCount: 3
  });
  const pausedCommand = pausedCommands.find((command) => command.id === "toggle-live-logs")!;
  expect(pausedCommand.label).toBe("恢复实时日志");
  expect(pausedCommand.hint).toBe("3 条待处理");
});

it("recognises the command palette shortcut on macOS and elsewhere", () => {
  expect(isCommandPaletteShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
  expect(isCommandPaletteShortcut({ key: "K", metaKey: false, ctrlKey: true, altKey: false })).toBe(true);
  expect(isCommandPaletteShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: true })).toBe(false);
  expect(isCommandPaletteShortcut({ key: "j", metaKey: true, ctrlKey: false, altKey: false })).toBe(false);
});

it("labels the shortcut with the platform modifier", () => {
  expect(commandPaletteShortcutLabel({ platform: "MacIntel", userAgent: "Mozilla/5.0" })).toBe("⌘K");
  expect(commandPaletteShortcutLabel({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" })).toBe("Ctrl K");
  expect(commandPaletteShortcutLabel({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux)" })).toBe("Ctrl K");
  expect(saveShortcutLabel({ platform: "MacIntel", userAgent: "Mozilla/5.0" })).toBe("⌘S");
  expect(saveShortcutLabel({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" })).toBe("Ctrl S");
});

it("adds a save-draft command and recognises the config save shortcut", () => {
  const onSaveConfig = vi.fn();
  const commands = buildStudioCommands({
    onNavigate: () => undefined,
    onClose: () => undefined,
    health: null,
    themeMode: "auto",
    onThemeModeChange: () => undefined,
    onSaveConfig
  });
  const save = commands.find((command) => command.id === "save-config-draft")!;
  expect(save.label).toBe("保存配置草稿");
  expect(save.hint).toBe(saveShortcutLabel());
  save.run();
  expect(onSaveConfig).toHaveBeenCalledOnce();

  expect(isConfigSaveShortcut({ key: "s", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false })).toBe(true);
  expect(isConfigSaveShortcut({ key: "S", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, repeat: false })).toBe(true);
  expect(isConfigSaveShortcut({ key: "s", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, repeat: false })).toBe(false);
  expect(isConfigSaveShortcut({ key: "s", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, repeat: false })).toBe(false);
  expect(isConfigSaveShortcut({ key: "s", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: true })).toBe(false);
  expect(isConfigSaveShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false })).toBe(false);
});

it("builds a query-dependent open-request command for UUIDs and shared links", () => {
  const onOpen = vi.fn();
  const id = "123e4567-e89b-42d3-a456-426614174000";
  expect(buildOpenRequestCommand("", onOpen)).toBeNull();
  expect(buildOpenRequestCommand("timeout", onOpen)).toBeNull();
  expect(buildOpenRequestCommand(`${id.slice(0, 8)}-zzzz`, onOpen)).toBeNull();
  expect(buildOpenRequestCommand("http://127.0.0.1:7865/#logs?open=not-a-uuid", onOpen)).toBeNull();

  const command = buildOpenRequestCommand(`  ${id.toUpperCase()}  `, onOpen)!;
  expect(command).toMatchObject({ id: "open-request-id", label: `打开请求 ${id}`, group: "搜索" });
  command.run();
  expect(onOpen).toHaveBeenLastCalledWith(id);

  const link = `http://127.0.0.1:7865/#logs?status=error&open=${encodeURIComponent(id)}`;
  const linked = buildOpenRequestCommand(link, onOpen)!;
  expect(linked.label).toBe(`打开请求 ${id}`);
  linked.run();
  expect(onOpen).toHaveBeenLastCalledWith(id);
});

it("offers opening a request by UUID before the text search command", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const onOpen = vi.fn();
  const onSearch = vi.fn();
  const onClose = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <CommandPalette
        open
        onClose={onClose}
        commands={[{ id: "a", label: "前往日志", group: "导航", run: () => undefined }]}
        extraCommands={(query) => {
          const openCommand = buildOpenRequestCommand(query, onOpen);
          const searchCommand = buildLogSearchCommand(query, onSearch);
          return [...(openCommand ? [openCommand] : []), ...(searchCommand ? [searchCommand] : [])];
        }}
      />
    ));
    const input = document.body.querySelector<HTMLInputElement>(".command-input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, id);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const options = [...document.body.querySelectorAll<HTMLButtonElement>(".command-option")];
    expect(options.map((option) => option.querySelector(".command-option-label")?.textContent)).toEqual([
      `打开请求 ${id}`,
      `在日志中搜索“${id}”`
    ]);
    await act(async () => press(input, "Enter"));
    expect(onOpen).toHaveBeenCalledWith(id);
    expect(onSearch).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});
