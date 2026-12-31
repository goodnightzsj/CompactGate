import { CLAUDE_SCENE_LABELS, isClaudeScene } from "../../shared/claude-scheduling.js";
import { routeLabel } from "../../shared/route-meta.js";
import { isStreamOutcome, streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { isRequestResultCategory, requestResultCategoryLabel } from "../../shared/result-category.js";
import { isLogSearchRecoveryFilter, logSearchRecoveryFilterLabel } from "../../shared/web-search-recovery.js";
import { formatDurationMs } from "../shared/format.js";
import type { LogDrilldownFilter } from "../../shared/types.js";
import type { LogFilterState } from "./log-filter-url.js";
import { logFiltersToQuery, readLogFiltersFromHash } from "./log-filter-url.js";
import { ALL_HOSTS_FILTER } from "./log-utils.js";

export interface LogSavedView {
  id: string;
  name: string;
  filters: LogFilterState;
}

export const LOG_VIEWS_STORAGE_KEY = "compactgate-log-views";
export const LOG_VIEW_NAME_MAX = 40;
export const LOG_VIEWS_MAX = 20;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function sanitizeDrilldown(value: unknown): LogDrilldownFilter | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.from !== "string" || typeof record.to !== "string" || !record.from || !record.to) return undefined;
  const drilldown: LogDrilldownFilter = { from: record.from, to: record.to };
  if (typeof record.calendar_tz === "string" && record.calendar_tz) drilldown.calendar_tz = record.calendar_tz;
  if (record.model === null || typeof record.model === "string") drilldown.model = record.model;
  return drilldown;
}

/** Keeps only the fields the log URL codec understands, so a hand-edited entry cannot inject junk. */
export function sanitizeLogFilters(value: unknown): LogFilterState {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const route = record.route === "primary" || record.route === "compact" || record.route === "claude" ? record.route : "all";
  const status = record.status === "error" || record.status === "normal" ? record.status : "all";
  const host = typeof record.host === "string" && record.host ? record.host : ALL_HOSTS_FILTER;
  const search = typeof record.search === "string" ? record.search : "";
  const state: LogFilterState = { route, status, host, search };
  if (record.responseModel === null || typeof record.responseModel === "string") state.responseModel = record.responseModel;
  if (record.keyName === null || typeof record.keyName === "string") state.keyName = record.keyName;
  if (record.profileId === null || typeof record.profileId === "string") state.profileId = record.profileId === "" ? null : record.profileId;
  if (record.outcome === null || isStreamOutcome(record.outcome)) state.outcome = record.outcome;
  if (record.resultCategory === null || isRequestResultCategory(record.resultCategory)) state.resultCategory = record.resultCategory;
  if (typeof record.endpoint === "string" && record.endpoint) state.endpoint = record.endpoint;
  if (typeof record.statusCode === "number" && Number.isSafeInteger(record.statusCode) && record.statusCode >= 100 && record.statusCode <= 599) {
    state.statusCode = record.statusCode;
  }
  if (typeof record.errorSummary === "string" && record.errorSummary.trim()) state.errorSummary = record.errorSummary.trim();
  if (typeof record.minDurationMs === "number" && Number.isSafeInteger(record.minDurationMs) && record.minDurationMs >= 1) {
    state.minDurationMs = record.minDurationMs;
  }
  if (typeof record.maxDurationMs === "number" && Number.isSafeInteger(record.maxDurationMs) && record.maxDurationMs >= 1) {
    state.maxDurationMs = record.maxDurationMs;
  }
  if (typeof record.minFirstTokenMs === "number" && Number.isSafeInteger(record.minFirstTokenMs) && record.minFirstTokenMs >= 1) {
    state.minFirstTokenMs = record.minFirstTokenMs;
  }
  if (typeof record.maxFirstTokenMs === "number" && Number.isSafeInteger(record.maxFirstTokenMs) && record.maxFirstTokenMs >= 1) {
    state.maxFirstTokenMs = record.maxFirstTokenMs;
  }
  if (typeof record.minPostFirstTokenMs === "number" && Number.isSafeInteger(record.minPostFirstTokenMs) && record.minPostFirstTokenMs >= 1) {
    state.minPostFirstTokenMs = record.minPostFirstTokenMs;
  }
  if (typeof record.maxPostFirstTokenMs === "number" && Number.isSafeInteger(record.maxPostFirstTokenMs) && record.maxPostFirstTokenMs >= 1) {
    state.maxPostFirstTokenMs = record.maxPostFirstTokenMs;
  }
  if (typeof record.minGenerationTps === "number" && Number.isSafeInteger(record.minGenerationTps) && record.minGenerationTps >= 1) {
    state.minGenerationTps = record.minGenerationTps;
  }
  if (typeof record.maxGenerationTps === "number" && Number.isSafeInteger(record.maxGenerationTps) && record.maxGenerationTps >= 1) {
    state.maxGenerationTps = record.maxGenerationTps;
  }
  if (isLogSearchRecoveryFilter(record.searchRecovery)) state.searchRecovery = record.searchRecovery;
  if (isClaudeScene(record.scene)) state.scene = record.scene;
  const drilldown = sanitizeDrilldown(record.drilldown);
  if (drilldown) state.drilldown = drilldown;
  return state;
}

/** Canonical form of the live filter state: the URL query is the single filter vocabulary. */
export function logViewFiltersFromState(filters: LogFilterState): LogFilterState {
  const query = logFiltersToQuery(filters);
  return readLogFiltersFromHash(query ? `#logs?${query}` : "#logs");
}

export function logViewHasFilters(filters: LogFilterState): boolean {
  return logFiltersToQuery(filters).length > 0;
}

/** Canonical query string used to compare a stored view with live filters. */
export function logViewQuery(filters: LogFilterState): string {
  return logFiltersToQuery(logViewFiltersFromState(filters));
}

export function logViewMatchesFilters(view: LogSavedView, filters: LogFilterState): boolean {
  return logViewQuery(view.filters) === logViewQuery(filters);
}

export function parseLogViews(raw: string | null): LogSavedView[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const views: LogSavedView[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const id = typeof record.id === "string" && record.id.length > 0 ? record.id : null;
      const name = typeof record.name === "string" ? record.name.trim().slice(0, LOG_VIEW_NAME_MAX) : "";
      if (!id || !name) continue;
      views.push({ id, name, filters: sanitizeLogFilters(record.filters) });
      if (views.length >= LOG_VIEWS_MAX) break;
    }
    return views;
  } catch {
    return [];
  }
}

export function readLogViews(storage: StorageLike | null = defaultStorage()): LogSavedView[] {
  if (!storage) return [];
  try {
    return parseLogViews(storage.getItem(LOG_VIEWS_STORAGE_KEY));
  } catch {
    return [];
  }
}

export function writeLogViews(views: LogSavedView[], storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(LOG_VIEWS_STORAGE_KEY, JSON.stringify(views.slice(-LOG_VIEWS_MAX)));
    return true;
  } catch {
    return false;
  }
}

export const LOG_VIEWS_EXPORT_VERSION = 1;

export interface LogViewsExportDocument {
  version: 1;
  exported_at: string;
  views: LogSavedView[];
}

export function buildLogViewsExport(views: LogSavedView[], now: Date = new Date()): LogViewsExportDocument {
  return {
    version: LOG_VIEWS_EXPORT_VERSION,
    exported_at: now.toISOString(),
    views: views.map((view) => ({ ...view, filters: { ...view.filters } }))
  };
}

export function serializeLogViews(views: LogSavedView[], now: Date = new Date()): string {
  return JSON.stringify(buildLogViewsExport(views, now), null, 2);
}

/** Parses either a versioned export document or a bare array of saved views. */
export function parseLogViewsImport(raw: string): { views: LogSavedView[]; skipped: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("导入文件不是有效的 JSON。");
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { views?: unknown }).views)
      ? (parsed as { views: unknown[] }).views
      : null;
  if (!list) throw new Error("导入文件缺少视图列表。");
  const views = parseLogViews(JSON.stringify(list));
  return { views, skipped: Math.max(0, list.length - views.length) };
}

export function mergeImportedLogViews(
  existing: LogSavedView[],
  imported: LogSavedView[]
): { views: LogSavedView[]; added: number; replaced: number } {
  const merged = existing.map((view) => ({ ...view, filters: { ...view.filters } }));
  let added = 0;
  let replaced = 0;
  for (const importedView of imported) {
    const sameName = merged.find((view) => view.name === importedView.name);
    if (sameName) {
      sameName.filters = logViewFiltersFromState(importedView.filters);
      replaced += 1;
      continue;
    }
    let id = importedView.id;
    let suffix = 1;
    while (merged.some((view) => view.id === id)) {
      id = `${importedView.id}-imported-${suffix}`;
      suffix += 1;
    }
    merged.push({ ...importedView, id, filters: logViewFiltersFromState(importedView.filters) });
    added += 1;
  }
  return { views: merged.slice(-LOG_VIEWS_MAX), added, replaced };
}

export function createLogSavedView(name: string, filters: LogFilterState, now = Date.now()): LogSavedView {
  const trimmed = name.trim().slice(0, LOG_VIEW_NAME_MAX);
  return {
    id: `view-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: trimmed,
    filters: logViewFiltersFromState(filters)
  };
}

export function logViewSummary(filters: LogFilterState): string {
  const parts = [
    filters.route !== "all" ? routeLabel(filters.route) : null,
    filters.status !== "all" ? (filters.status === "error" ? "错误" : "正常") : null,
    filters.host !== ALL_HOSTS_FILTER ? `上游：${filters.host}` : null,
    filters.search ? `搜索：${filters.search}` : null,
    filters.responseModel !== undefined ? `响应模型：${filters.responseModel ?? "未识别模型"}` : null,
    filters.keyName !== undefined ? `凭据：${filters.keyName ?? "未标注凭据"}` : null,
    filters.profileId !== undefined ? `档案：${filters.profileId || "未记录档案"}` : null,
    filters.outcome !== undefined ? `结果：${streamOutcomeLabel(filters.outcome)}` : null,
    filters.resultCategory !== undefined ? `结果类别：${requestResultCategoryLabel(filters.resultCategory)}` : null,
    filters.endpoint !== undefined ? `端点：${filters.endpoint}` : null,
    filters.statusCode !== undefined ? `状态码：${filters.statusCode}` : null,
    filters.errorSummary !== undefined ? `错误：${filters.errorSummary}` : null,
    filters.minDurationMs !== undefined ? `耗时 ≥ ${formatDurationMs(filters.minDurationMs)}` : null,
    filters.maxDurationMs !== undefined ? `耗时 < ${formatDurationMs(filters.maxDurationMs)}` : null,
    filters.minFirstTokenMs !== undefined ? `首响应 ≥ ${formatDurationMs(filters.minFirstTokenMs)}` : null,
    filters.maxFirstTokenMs !== undefined ? `首响应 < ${formatDurationMs(filters.maxFirstTokenMs)}` : null,
    filters.minPostFirstTokenMs !== undefined ? `首响应后耗时 ≥ ${formatDurationMs(filters.minPostFirstTokenMs)}` : null,
    filters.maxPostFirstTokenMs !== undefined ? `首响应后耗时 < ${formatDurationMs(filters.maxPostFirstTokenMs)}` : null,
    filters.minGenerationTps !== undefined ? `生成速度 ≥ ${filters.minGenerationTps} tok/s` : null,
    filters.maxGenerationTps !== undefined ? `生成速度 < ${filters.maxGenerationTps} tok/s` : null,
    filters.searchRecovery !== undefined ? `搜索回退：${logSearchRecoveryFilterLabel(filters.searchRecovery)}` : null,
    filters.scene !== undefined ? `Claude 场景：${CLAUDE_SCENE_LABELS[filters.scene]}` : null,
    filters.drilldown ? "限定时间与模型" : null
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "无筛选条件";
}
