import { useEffect } from "react";
import type { StudioPage } from "../app-types.js";
import type { AnalyticsPreferences } from "./AnalyticsDashboardPage.js";
import type { UsagePreferences } from "./UsageAnalyticsPage.js";
import {
  dateInputsToRange,
  defaultUsageDates,
  type AnalyticsGranularity,
  type AnalyticsPreset
} from "./analytics-data.js";

const DEFAULT_ANALYTICS_PREFERENCES: AnalyticsPreferences = {
  preset: "24h",
  sourceDimension: "platform",
  sourceMeasure: "requests",
  modelMeasure: "requests",
  customRange: null,
  latencyTrend: "average"
};

const PRESETS: readonly AnalyticsPreset[] = ["24h", "7d", "30d"];
const DIMENSIONS = ["platform", "host"] as const;
const MEASURES = ["requests", "total_tokens"] as const;
const LATENCY_TRENDS = ["average", "p50", "p95"] as const;
const GRANULARITIES: readonly AnalyticsGranularity[] = ["hour", "day"];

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
  return params.toString();
}

/** Reads usage preferences from `#usage?from=2026-12-01&to=2026-12-07&…`. */
export function readUsagePreferencesFromHash(hash: string): UsagePreferences | null {
  if (hashPage(hash) !== "usage") return null;
  const params = hashQuery(hash);
  if (!params) return null;
  const hasAny = params.has("from") || params.has("to") || params.has("granularity") || params.has("endpoint");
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
    endpointMeasure: pick(params.get("endpoint"), MEASURES) ?? "requests"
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
