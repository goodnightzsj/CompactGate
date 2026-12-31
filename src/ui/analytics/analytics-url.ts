import { useEffect } from "react";
import type { StudioPage } from "../app-types.js";
import type {
  AnalyticsPreferences,
  EndpointSortKey,
  ModelPathSortKey,
  ModelSortKey
} from "./AnalyticsDashboardPage.js";
import type { UsagePreferences, UsageModelSortKey, UsageProfileSortKey } from "./UsageAnalyticsPage.js";
import { CLAUDE_SCENES } from "../../shared/claude-scheduling.js";
import {
  dateInputsToRange,
  defaultUsageDates,
  type AnalyticsGranularity,
  type AnalyticsPreset,
  type AnalyticsRouteFilter,
  type AnalyticsSceneFilter,
  type AnalyticsStatusFilter,
  type SortDirection,
  type SortPreference
} from "./analytics-data.js";

const DEFAULT_ANALYTICS_PREFERENCES: AnalyticsPreferences = {
  preset: "24h",
  sourceDimension: "platform",
  sourceMeasure: "requests",
  modelMeasure: "requests",
  customRange: null,
  latencyTrend: "average",
  speedTrend: "average",
  modelSort: { key: "requests", direction: "descending" },
  modelPathSort: { key: "requests", direction: "descending" },
  endpointSort: { key: "requests", direction: "descending" },
  routeFilter: "all"
};

const PRESETS: readonly AnalyticsPreset[] = ["24h", "7d", "30d"];
const DIMENSIONS = ["platform", "host"] as const;
const MEASURES = ["requests", "total_tokens"] as const;
const LATENCY_TRENDS = ["average", "p50", "p95"] as const;
const MODEL_SORT_KEYS: readonly ModelSortKey[] = [
  "requests", "error_requests", "average_duration_ms", "average_first_token_ms", "average_post_first_token_ms",
  "duration_p50_ms", "duration_p95_ms", "first_token_p50_ms", "first_token_p95_ms",
  "post_first_token_p50_ms", "post_first_token_p95_ms"
];
const MODEL_PATH_SORT_KEYS: readonly ModelPathSortKey[] = [
  "requests", "error_requests", "cache_hit_rate", "total_tokens", "average_duration_ms"
];
const ENDPOINT_SORT_KEYS: readonly EndpointSortKey[] = MODEL_SORT_KEYS;
const USAGE_MODEL_SORT_KEYS: readonly UsageModelSortKey[] = [
  "requests", "error_requests", "input_tokens", "output_tokens", "cache_read_tokens",
  "cache_creation_tokens", "cache_hit_rate", "total_tokens", "average_duration_ms", "average_generation_tps"
];
const DEFAULT_USAGE_MODEL_SORT: SortPreference<UsageModelSortKey> = { key: "requests", direction: "descending" };
const USAGE_PROFILE_SORT_KEYS: readonly UsageProfileSortKey[] = USAGE_MODEL_SORT_KEYS;
const DEFAULT_USAGE_PROFILE_SORT: SortPreference<UsageProfileSortKey> = { key: "requests", direction: "descending" };
const GRANULARITIES: readonly AnalyticsGranularity[] = ["hour", "day"];
const ROUTE_FILTERS: readonly AnalyticsRouteFilter[] = ["all", "primary", "compact", "claude"];
const SCENE_FILTERS: readonly AnalyticsSceneFilter[] = ["all", ...CLAUDE_SCENES];
const STATUS_FILTERS: readonly AnalyticsStatusFilter[] = ["all", "normal", "error"];

function hashPage(hash: string): string {
  return hash.replace(/^#/, "").split("?")[0];
}

function hashQuery(hash: string): URLSearchParams | null {
  const start = hash.indexOf("?");
  return start < 0 ? null : new URLSearchParams(hash.slice(start + 1));
}

function pick<T extends string>(value: string | null, allowed: readonly T[]): T | undefined {
  return value !== null && (allowed as readonly string[]).includes(value) ? value as T : undefined;
}

function readProfileFilter(params: URLSearchParams): string | null | undefined {
  if (!params.has("profile_id")) return undefined;
  const value = params.get("profile_id") ?? "";
  return value === "" ? null : value;
}

function writeProfileFilter(params: URLSearchParams, profileFilter: string | null | undefined): void {
  if (profileFilter !== undefined) params.set("profile_id", profileFilter ?? "");
}

function readModelFilter(params: URLSearchParams): string | null | undefined {
  if (!params.has("model")) return undefined;
  const value = params.get("model") ?? "";
  return value === "" ? null : value;
}

function writeModelFilter(params: URLSearchParams, modelFilter: string | null | undefined): void {
  if (modelFilter !== undefined) params.set("model", modelFilter ?? "");
}

function readCustomRange(params: URLSearchParams): { from: string; to: string } | null {
  const from = params.get("from");
  const to = params.get("to");
  if (!from || !to) return null;
  try {
    dateInputsToRange(from, to);
  } catch {
    return null;
  }
  return { from, to };
}

/**
 * Reads one table sort pair (`sort=duration_p95_ms&dir=asc`). An omitted `dir`
 * keeps the default descending order; an omitted or unknown key falls back to
 * the default key, and a pair with neither side valid is ignored.
 */
function readSortPreference<K extends string>(
  params: URLSearchParams,
  keyParam: string,
  dirParam: string,
  allowed: readonly K[],
  fallback: SortPreference<K>
): SortPreference<K> | null {
  const key = pick(params.get(keyParam), allowed);
  const rawDirection = params.get(dirParam);
  const direction: SortDirection | undefined = rawDirection === "asc"
    ? "ascending"
    : rawDirection === "desc"
      ? "descending"
      : undefined;
  if (!key && !direction) return null;
  return { key: key ?? fallback.key, direction: direction ?? fallback.direction };
}

/** Writes only non-default sorts; ascending is explicit as `dir=asc` (or `path_dir=asc`). */
function writeSortPreference<K extends string>(
  params: URLSearchParams,
  keyParam: string,
  dirParam: string,
  sort: SortPreference<K>,
  fallback: SortPreference<K>
): void {
  if (sort.key === fallback.key && sort.direction === fallback.direction) return;
  params.set(keyParam, sort.key);
  if (sort.direction === "ascending") params.set(dirParam, "asc");
}

/** Reads dashboard preferences from `#analytics?preset=7d&source=host&…` or `#analytics?from=…&to=…`. */
export function readAnalyticsPreferencesFromHash(hash: string): AnalyticsPreferences | null {
  if (hashPage(hash) !== "analytics") return null;
  const params = hashQuery(hash);
  if (!params) return null;
  const preferences: AnalyticsPreferences = { ...DEFAULT_ANALYTICS_PREFERENCES };
  let found = false;
  // A valid calendar range owns the window; the preset only matters without one.
  const customRange = readCustomRange(params);
  if (customRange) {
    preferences.customRange = customRange;
    found = true;
  } else {
    const preset = pick(params.get("preset"), PRESETS);
    if (preset) { preferences.preset = preset; found = true; }
  }
  const source = pick(params.get("source"), DIMENSIONS);
  if (source) { preferences.sourceDimension = source; found = true; }
  const sourceMeasure = pick(params.get("source_measure"), MEASURES);
  if (sourceMeasure) { preferences.sourceMeasure = sourceMeasure; found = true; }
  const modelMeasure = pick(params.get("model_measure"), MEASURES);
  if (modelMeasure) { preferences.modelMeasure = modelMeasure; found = true; }
  const latencyTrend = pick(params.get("trend"), LATENCY_TRENDS);
  if (latencyTrend) { preferences.latencyTrend = latencyTrend; found = true; }
  const speedTrend = pick(params.get("speed_trend"), LATENCY_TRENDS);
  if (speedTrend) { preferences.speedTrend = speedTrend; found = true; }
  const routeFilter = pick(params.get("route"), ROUTE_FILTERS);
  if (routeFilter) { preferences.routeFilter = routeFilter; found = true; }
  const sceneFilter = pick(params.get("scene"), SCENE_FILTERS);
  if (sceneFilter) { preferences.sceneFilter = sceneFilter; found = true; }
  const profileFilter = readProfileFilter(params);
  if (profileFilter !== undefined) { preferences.profileFilter = profileFilter; found = true; }
  const statusFilter = pick(params.get("status"), STATUS_FILTERS);
  if (statusFilter) { preferences.statusFilter = statusFilter; found = true; }
  const modelFilter = readModelFilter(params);
  if (modelFilter !== undefined) { preferences.modelFilter = modelFilter; found = true; }
  const modelSort = readSortPreference(params, "sort", "dir", MODEL_SORT_KEYS, DEFAULT_ANALYTICS_PREFERENCES.modelSort);
  if (modelSort) { preferences.modelSort = modelSort; found = true; }
  const modelPathSort = readSortPreference(params, "path_sort", "path_dir", MODEL_PATH_SORT_KEYS, DEFAULT_ANALYTICS_PREFERENCES.modelPathSort);
  if (modelPathSort) { preferences.modelPathSort = modelPathSort; found = true; }
  const endpointSort = readSortPreference(params, "endpoint_sort", "endpoint_dir", ENDPOINT_SORT_KEYS, DEFAULT_ANALYTICS_PREFERENCES.endpointSort);
  if (endpointSort) { preferences.endpointSort = endpointSort; found = true; }
  return found ? preferences : null;
}

/** Serializes non-default dashboard preferences; defaults produce "". */
export function analyticsPreferencesQuery(preferences: AnalyticsPreferences): string {
  const params = new URLSearchParams();
  if (preferences.customRange) {
    params.set("from", preferences.customRange.from);
    params.set("to", preferences.customRange.to);
  } else if (preferences.preset !== DEFAULT_ANALYTICS_PREFERENCES.preset) {
    params.set("preset", preferences.preset);
  }
  if (preferences.sourceDimension !== DEFAULT_ANALYTICS_PREFERENCES.sourceDimension) {
    params.set("source", preferences.sourceDimension);
  }
  if (preferences.sourceMeasure !== DEFAULT_ANALYTICS_PREFERENCES.sourceMeasure) {
    params.set("source_measure", preferences.sourceMeasure);
  }
  if (preferences.modelMeasure !== DEFAULT_ANALYTICS_PREFERENCES.modelMeasure) {
    params.set("model_measure", preferences.modelMeasure);
  }
  if (preferences.latencyTrend !== DEFAULT_ANALYTICS_PREFERENCES.latencyTrend) {
    params.set("trend", preferences.latencyTrend);
  }
  if (preferences.speedTrend !== DEFAULT_ANALYTICS_PREFERENCES.speedTrend) {
    params.set("speed_trend", preferences.speedTrend);
  }
  if (preferences.routeFilter !== DEFAULT_ANALYTICS_PREFERENCES.routeFilter) {
    params.set("route", preferences.routeFilter);
  }
  if (preferences.sceneFilter && preferences.sceneFilter !== "all") {
    params.set("scene", preferences.sceneFilter);
  }
  writeProfileFilter(params, preferences.profileFilter);
  if (preferences.statusFilter && preferences.statusFilter !== "all") {
    params.set("status", preferences.statusFilter);
  }
  writeModelFilter(params, preferences.modelFilter);
  writeSortPreference(params, "sort", "dir", preferences.modelSort, DEFAULT_ANALYTICS_PREFERENCES.modelSort);
  writeSortPreference(params, "path_sort", "path_dir", preferences.modelPathSort, DEFAULT_ANALYTICS_PREFERENCES.modelPathSort);
  writeSortPreference(params, "endpoint_sort", "endpoint_dir", preferences.endpointSort, DEFAULT_ANALYTICS_PREFERENCES.endpointSort);
  return params.toString();
}

/** Reads usage preferences from `#usage?from=2026-12-01&to=2026-12-07&…`. */
export function readUsagePreferencesFromHash(hash: string): UsagePreferences | null {
  if (hashPage(hash) !== "usage") return null;
  const params = hashQuery(hash);
  if (!params) return null;
  const modelSort = readSortPreference(params, "model_sort", "model_dir", USAGE_MODEL_SORT_KEYS, DEFAULT_USAGE_MODEL_SORT);
  const profileSort = readSortPreference(params, "profile_sort", "profile_dir", USAGE_PROFILE_SORT_KEYS, DEFAULT_USAGE_PROFILE_SORT);
  const routeFilter = pick(params.get("route"), ROUTE_FILTERS);
  const sceneFilter = pick(params.get("scene"), SCENE_FILTERS);
  const profileFilter = readProfileFilter(params);
  const statusFilter = pick(params.get("status"), STATUS_FILTERS);
  const modelFilter = readModelFilter(params);
  const hasAny = params.has("from") || params.has("to") || params.has("granularity") ||
    params.has("endpoint") || modelSort !== null || profileSort !== null || routeFilter !== undefined ||
    sceneFilter !== undefined || profileFilter !== undefined || statusFilter !== undefined ||
    modelFilter !== undefined;
  if (!hasAny) return null;
  const defaults = defaultUsageDates();
  const from = params.get("from") ?? defaults.from;
  const to = params.get("to") ?? defaults.to;
  try {
    dateInputsToRange(from, to);
  } catch {
    return null;
  }
  return {
    from,
    to,
    granularity: pick(params.get("granularity"), GRANULARITIES) ?? "day",
    endpointMeasure: pick(params.get("endpoint"), MEASURES) ?? "requests",
    modelSort: modelSort ?? DEFAULT_USAGE_MODEL_SORT,
    routeFilter: routeFilter ?? "all",
    ...(sceneFilter !== undefined ? { sceneFilter } : {}),
    ...(profileFilter !== undefined ? { profileFilter } : {}),
    ...(statusFilter !== undefined ? { statusFilter } : {}),
    ...(modelFilter !== undefined ? { modelFilter } : {}),
    ...(profileSort !== null ? { profileSort } : {})
  };
}

/** Serializes usage preferences against today's default range; defaults produce "". */
export function usagePreferencesQuery(preferences: UsagePreferences): string {
  const params = new URLSearchParams();
  const defaults = defaultUsageDates();
  if (preferences.from !== defaults.from) params.set("from", preferences.from);
  if (preferences.to !== defaults.to) params.set("to", preferences.to);
  if (preferences.granularity !== "day") params.set("granularity", preferences.granularity);
  if (preferences.endpointMeasure !== "requests") params.set("endpoint", preferences.endpointMeasure);
  if (preferences.routeFilter !== "all") params.set("route", preferences.routeFilter);
  if (preferences.sceneFilter && preferences.sceneFilter !== "all") params.set("scene", preferences.sceneFilter);
  writeProfileFilter(params, preferences.profileFilter);
  if (preferences.statusFilter && preferences.statusFilter !== "all") params.set("status", preferences.statusFilter);
  writeModelFilter(params, preferences.modelFilter);
  writeSortPreference(params, "model_sort", "model_dir", preferences.modelSort, DEFAULT_USAGE_MODEL_SORT);
  writeSortPreference(params, "profile_sort", "profile_dir", preferences.profileSort ?? DEFAULT_USAGE_PROFILE_SORT, DEFAULT_USAGE_PROFILE_SORT);
  return params.toString();
}

export function analyticsPreferencesHash(preferences: AnalyticsPreferences, currentHash: string): string | null {
  if (hashPage(currentHash) !== "analytics") return null;
  const query = analyticsPreferencesQuery(preferences);
  return query ? `#analytics?${query}` : "#analytics";
}

export function usagePreferencesHash(preferences: UsagePreferences, currentHash: string): string | null {
  if (hashPage(currentHash) !== "usage") return null;
  const query = usagePreferencesQuery(preferences);
  return query ? `#usage?${query}` : "#usage";
}

function replaceHash(nextHash: string | null): void {
  if (typeof window === "undefined" || nextHash === null || nextHash === window.location.hash) return;
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${window.location.search}${nextHash}`
  );
}

export function writeAnalyticsPreferencesToHash(preferences: AnalyticsPreferences): void {
  if (typeof window === "undefined") return;
  replaceHash(analyticsPreferencesHash(preferences, window.location.hash));
}

export function writeUsagePreferencesToHash(preferences: UsagePreferences): void {
  if (typeof window === "undefined") return;
  replaceHash(usagePreferencesHash(preferences, window.location.hash));
}

/**
 * Keeps the analytics and usage views shareable: preferences are mirrored into
 * the hash while their page is open and restored from it on a fresh load.
 */
export function useAnalyticsPreferencesUrl(
  currentPage: StudioPage,
  analyticsPreferences: AnalyticsPreferences | null,
  usagePreferences: UsagePreferences | null
): void {
  useEffect(() => {
    if (currentPage === "analytics" && analyticsPreferences) writeAnalyticsPreferencesToHash(analyticsPreferences);
  }, [currentPage, analyticsPreferences]);
  useEffect(() => {
    if (currentPage === "usage" && usagePreferences) writeUsagePreferencesToHash(usagePreferences);
  }, [currentPage, usagePreferences]);
}
