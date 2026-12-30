import type { HealthResponse } from "../../shared/types.js";
import type { StudioPage, ThemeMode } from "../app-types.js";
import { CONFIG_TABS } from "../config/config-tabs.js";
import type { ConfigTab } from "../config/types.js";
import { logViewSummary, type LogSavedView } from "../logs/log-views.js";
import type { CommandPaletteCommand } from "./CommandPalette.js";

/** ⌘K on macOS, Ctrl+K elsewhere; never fires with Alt held. */
export function isCommandPaletteShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">
): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k";
}

/** ⌘S / Ctrl+S saves the config draft; ignore Alt/Shift chords and repeats. */
export function isConfigSaveShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat">
): boolean {
  return !event.repeat && !event.altKey && !event.shiftKey &&
    (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s";
}

/** Text controls keep their own keys; page-level shortcuts stay out of them. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";
}

/** Shortcut hint shown in the sidebar trigger; matches the platform's modifier key. */
export function commandPaletteShortcutLabel(
  navigatorLike: { platform?: string; userAgent?: string } = navigator
): string {
  return shortcutLabel("K", navigatorLike);
}

export function saveShortcutLabel(
  navigatorLike: { platform?: string; userAgent?: string } = navigator
): string {
  return shortcutLabel("S", navigatorLike);
}

function shortcutLabel(key: string, navigatorLike: { platform?: string; userAgent?: string }): string {
  const hint = `${navigatorLike.platform ?? ""} ${navigatorLike.userAgent ?? ""}`;
  return /mac|iphone|ipad|ipod/i.test(hint) ? `⌘${key}` : `Ctrl ${key}`;
}

const PAGE_COMMANDS: Array<{ page: StudioPage; label: string; keywords: string }> = [
  { page: "dashboard", label: "总览", keywords: "overview dashboard home 首页" },
  { page: "analytics", label: "仪表盘", keywords: "analytics traffic 流量 趋势" },
  { page: "usage", label: "用量", keywords: "usage token cost 统计" },
  { page: "logs", label: "日志", keywords: "logs requests 请求" },
  { page: "samples", label: "样本概览", keywords: "samples 样本" },
  { page: "routes", label: "路由", keywords: "routes routing 分流 试算" },
  { page: "config", label: "配置", keywords: "config settings 设置 档案" },
  { page: "health", label: "健康", keywords: "health status 状态 上游" }
];

const THEME_COMMANDS: Array<{ mode: ThemeMode; label: string }> = [
  { mode: "auto", label: "自动" },
  { mode: "light", label: "浅色" },
  { mode: "dark", label: "深色" }
];

async function copyText(value: string): Promise<string> {
  try {
    if (!navigator.clipboard) throw new Error("当前浏览器不支持剪贴板");
    await navigator.clipboard.writeText(value);
    return `已复制 ${value}`;
  } catch (error) {
    return `复制失败：${error instanceof Error ? error.message : "未知错误"}`;
  }
}

export function buildStudioCommands({
  onNavigate,
  onNavigateConfigTab,
  onClose,
  health,
  themeMode,
  onThemeModeChange,
  onExport,
  onSaveConfig,
  onRefreshHealth,
  onRefreshLogs,
  onToggleLiveLogs,
  onOpenErrorLogs,
  logsLivePaused = false,
  pausedLogCount = 0,
  onShowShortcuts
}: {
  onNavigate: (page: StudioPage) => void;
  onNavigateConfigTab?: (tab: ConfigTab) => void;
  onClose: () => void;
  health: HealthResponse | null;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  onExport?: () => void | Promise<void>;
  onSaveConfig?: () => void | Promise<void>;
  onRefreshHealth?: () => void;
  onRefreshLogs?: () => void;
  onToggleLiveLogs?: () => void;
  /** Clears log filters, selects errors and navigates to the logs page. */
  onOpenErrorLogs?: () => void;
  logsLivePaused?: boolean;
  pausedLogCount?: number;
  onShowShortcuts?: () => void;
}): CommandPaletteCommand[] {
  const commands: CommandPaletteCommand[] = PAGE_COMMANDS.map(({ page, label, keywords }) => ({
    id: `page-${page}`,
    label: `前往${label}`,
    hint: "页面",
    group: "导航",
    keywords,
    run: () => { onNavigate(page); onClose(); }
  }));

  if (onNavigateConfigTab) {
    for (const tab of CONFIG_TABS) {
      commands.push({
        id: `config-tab-${tab.id}`,
        label: `前往配置·${tab.label}`,
        hint: "配置页签",
        group: "导航",
        keywords: `config tab ${tab.id} 配置 ${tab.label} ${tab.title}`,
        run: () => { onNavigateConfigTab(tab.id); onClose(); }
      });
    }
  }

  for (const theme of THEME_COMMANDS) {
    commands.push({
      id: `theme-${theme.mode}`,
      label: `主题：${theme.label}`,
      hint: themeMode === theme.mode ? "当前" : undefined,
      group: "操作",
      keywords: "theme dark light auto 主题 深色 浅色 自动",
      run: () => { onThemeModeChange(theme.mode); }
    });
  }

  if (onExport) {
    commands.push({
      id: "export-config",
      label: "导出配置",
      hint: "下载 JSON",
      group: "操作",
      keywords: "export backup download 导出 备份",
      run: () => onExport()
    });
  }

  if (onSaveConfig) {
    commands.push({
      id: "save-config-draft",
      label: "保存配置草稿",
      hint: saveShortcutLabel(),
      group: "操作",
      keywords: "save config draft apply 保存 配置 草稿 应用",
      run: () => onSaveConfig()
    });
  }

  if (onRefreshHealth) {
    commands.push({
      id: "refresh-health",
      label: "刷新健康状态",
      group: "操作",
      keywords: "refresh health status 刷新 健康 状态",
      run: () => { onRefreshHealth(); }
    });
  }

  if (onRefreshLogs) {
    commands.push({
      id: "refresh-logs",
      label: "刷新日志",
      group: "操作",
      keywords: "refresh logs requests 刷新 日志 请求",
      run: () => { onRefreshLogs(); }
    });
  }

  if (onToggleLiveLogs) {
    commands.push({
      id: "toggle-live-logs",
      label: logsLivePaused ? "恢复实时日志" : "暂停实时日志",
      hint: logsLivePaused ? (pausedLogCount > 0 ? `${pausedLogCount} 条待处理` : "已暂停") : "实时插入",
      group: "操作",
      keywords: "pause resume live logs streaming 暂停 恢复 实时 日志 冻结",
      run: () => { onToggleLiveLogs(); }
    });
  }

  if (onOpenErrorLogs) {
    commands.push({
      id: "open-error-logs",
      label: "查看错误日志",
      hint: "仅筛选错误",
      group: "操作",
      keywords: "error errors failed logs 错误 日志 筛选 排查",
      run: () => { onOpenErrorLogs(); onClose(); }
    });
  }

  if (onShowShortcuts) {
    commands.push({
      id: "show-shortcuts",
      label: "查看键盘快捷键",
      hint: "?",
      group: "操作",
      keywords: "keyboard shortcuts help keys 快捷键 帮助 键盘",
      run: () => { onShowShortcuts(); }
    });
  }

  if (health?.listen) {
    commands.push(
      {
        id: "copy-openai-endpoint",
        label: "复制 OpenAI 端点",
        hint: `http://${health.listen}/v1`,
        group: "操作",
        keywords: "copy endpoint openai codex url 复制 端点",
        run: () => copyText(`http://${health.listen}/v1`)
      },
      {
        id: "copy-claude-endpoint",
        label: "复制 Claude 端点",
        hint: `http://${health.listen}/anthropic`,
        group: "操作",
        keywords: "copy endpoint claude anthropic url 复制 端点",
        run: () => copyText(`http://${health.listen}/anthropic`)
      }
    );
  }

  return commands;
}

/** Query-dependent palette entries for the browser-local saved log views. */
export function buildSavedLogViewCommands(
  views: readonly LogSavedView[],
  onApply: (view: LogSavedView) => void,
  query = ""
): CommandPaletteCommand[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return views.flatMap((view) => {
    const summary = logViewSummary(view.filters);
    const haystack = `日志视图 ${view.name} ${summary}`.toLowerCase();
    if (!terms.every((term) => haystack.includes(term))) return [];
    return [{
      id: `log-view-${view.id}`,
      label: `日志视图：${view.name}`,
      hint: summary,
      group: "日志视图",
      keywords: `saved view logs 已存视图 筛选 ${view.name} ${summary}`,
      run: () => onApply(view)
    }];
  });
}

/** Query-dependent palette entry: jump to the logs page with this search. */
export function buildLogSearchCommand(
  query: string,
  onSearch: (query: string) => void
): CommandPaletteCommand | null {
  const keyword = query.trim();
  if (!keyword) return null;
  return {
    id: "search-logs",
    label: `在日志中搜索“${keyword}”`,
    hint: "日志",
    group: "搜索",
    keywords: "search logs 搜索 日志",
    run: () => { onSearch(keyword); }
  };
}

const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Accepts a bare request UUID or a shared log link carrying `open=<uuid>`. */
function requestIdFromQuery(query: string): string | null {
  const trimmed = query.trim();
  if (REQUEST_ID_PATTERN.test(trimmed)) return trimmed.toLowerCase();
  const open = /[?&#]open=([^&#\s]+)/.exec(trimmed)?.[1];
  if (!open) return null;
  try {
    const decoded = decodeURIComponent(open);
    return REQUEST_ID_PATTERN.test(decoded) ? decoded.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Query-dependent palette entry: open one request in the logs inspector. */
export function buildOpenRequestCommand(
  query: string,
  onOpen: (requestId: string) => void
): CommandPaletteCommand | null {
  const requestId = requestIdFromQuery(query);
  if (!requestId) return null;
  return {
    id: "open-request-id",
    label: `打开请求 ${requestId}`,
    hint: "日志详情",
    group: "搜索",
    keywords: "open request id uuid logs 打开 请求 日志 详情",
    run: () => { onOpen(requestId); }
  };
}
