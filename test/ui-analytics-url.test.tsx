// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { StudioPage } from "../src/ui/app-types.js";
import type { AnalyticsPreferences } from "../src/ui/analytics/AnalyticsDashboardPage.js";
import type { UsagePreferences } from "../src/ui/analytics/UsageAnalyticsPage.js";
import { defaultUsageDates } from "../src/ui/analytics/analytics-data.js";
import {
  analyticsPreferencesHash,
  analyticsPreferencesQuery,
  readAnalyticsPreferencesFromHash,
  readUsagePreferencesFromHash,
  usagePreferencesHash,
  usagePreferencesQuery,
  useAnalyticsPreferencesUrl,
  writeAnalyticsPreferencesToHash,
  writeUsagePreferencesToHash
} from "../src/ui/analytics/analytics-url.js";

afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const DEFAULT_ANALYTICS = {
  preset: "24h" as const,
  sourceDimension: "platform" as const,
  sourceMeasure: "requests" as const,
  modelMeasure: "requests" as const,
  customRange: null,
  latencyTrend: "average" as const,
  speedTrend: "average" as const,
  modelSort: { key: "requests" as const, direction: "descending" as const },
  modelPathSort: { key: "requests" as const, direction: "descending" as const },
  endpointSort: { key: "requests" as const, direction: "descending" as const },
  routeFilter: "all" as const
};

it("reads dashboard preferences only from the analytics hash", () => {
  expect(readAnalyticsPreferencesFromHash("#logs?preset=7d")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?preset=1y&source=unknown")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?preset=7d&source=host")).toEqual({
    ...DEFAULT_ANALYTICS, preset: "7d", sourceDimension: "host"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?source_measure=total_tokens&model_measure=total_tokens")).toEqual({
    ...DEFAULT_ANALYTICS, sourceMeasure: "total_tokens", modelMeasure: "total_tokens"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?trend=p95")).toEqual({
    ...DEFAULT_ANALYTICS, latencyTrend: "p95"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?trend=median")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?speed_trend=p50")).toEqual({
    ...DEFAULT_ANALYTICS, speedTrend: "p50"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?speed_trend=median")).toBeNull();
});

it("reads a custom calendar range and lets it own the window over the preset", () => {
  expect(readAnalyticsPreferencesFromHash("#analytics?from=2026-12-01&to=2026-12-07")).toEqual({
    ...DEFAULT_ANALYTICS, customRange: { from: "2026-12-01", to: "2026-12-07" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?from=2026-12-01&to=2026-12-07&source=host&preset=7d")).toEqual({
    ...DEFAULT_ANALYTICS, sourceDimension: "host", customRange: { from: "2026-12-01", to: "2026-12-07" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?from=2026-12-10&to=2026-12-01")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?from=2026-12-01")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?to=2026-12-07")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?from=2026-12-01&to=2027-01-05")).toBeNull();
});

it("serializes only non-default dashboard preferences", () => {
  expect(analyticsPreferencesQuery(DEFAULT_ANALYTICS)).toBe("");
  const custom = { ...DEFAULT_ANALYTICS, preset: "30d" as const, sourceDimension: "host" as const, modelMeasure: "total_tokens" as const };
  expect(analyticsPreferencesQuery(custom)).toBe("preset=30d&source=host&model_measure=total_tokens");
  expect(analyticsPreferencesHash(DEFAULT_ANALYTICS, "#analytics")).toBe("#analytics");
  expect(analyticsPreferencesHash(custom, "#analytics")).toBe("#analytics?preset=30d&source=host&model_measure=total_tokens");
  expect(analyticsPreferencesHash(custom, "#logs")).toBeNull();
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(custom, "#analytics")!)).toEqual(custom);
});

it("serializes a custom range in place of the preset and round-trips it", () => {
  const ranged = {
    ...DEFAULT_ANALYTICS,
    preset: "30d" as const,
    sourceDimension: "host" as const,
    customRange: { from: "2026-12-01", to: "2026-12-07" }
  };
  expect(analyticsPreferencesQuery(ranged)).toBe("from=2026-12-01&to=2026-12-07&source=host");
  expect(analyticsPreferencesHash(ranged, "#analytics")).toBe("#analytics?from=2026-12-01&to=2026-12-07&source=host");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(ranged, "#analytics")!)).toEqual({
    ...DEFAULT_ANALYTICS, sourceDimension: "host", customRange: { from: "2026-12-01", to: "2026-12-07" }
  });
});

it("serializes the duration trend statistic and round-trips it with a custom range", () => {
  const withTrend = { ...DEFAULT_ANALYTICS, latencyTrend: "p95" as const, sourceDimension: "host" as const };
  expect(analyticsPreferencesQuery(withTrend)).toBe("source=host&trend=p95");
  expect(analyticsPreferencesHash(withTrend, "#analytics")).toBe("#analytics?source=host&trend=p95");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(withTrend, "#analytics")!)).toEqual(withTrend);
  const ranged = {
    ...DEFAULT_ANALYTICS,
    customRange: { from: "2026-12-01", to: "2026-12-07" },
    latencyTrend: "p50" as const
  };
  expect(analyticsPreferencesQuery(ranged)).toBe("from=2026-12-01&to=2026-12-07&trend=p50");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(ranged, "#analytics")!)).toEqual(ranged);
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, latencyTrend: "average" })).toBe("");
});

it("serializes the generation speed trend statistic independently and round-trips it", () => {
  const withSpeed = { ...DEFAULT_ANALYTICS, speedTrend: "p50" as const, latencyTrend: "p95" as const };
  expect(analyticsPreferencesQuery(withSpeed)).toBe("trend=p95&speed_trend=p50");
  expect(analyticsPreferencesHash(withSpeed, "#analytics")).toBe("#analytics?trend=p95&speed_trend=p50");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(withSpeed, "#analytics")!)).toEqual(withSpeed);
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, speedTrend: "p95" })).toBe("speed_trend=p95");
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, speedTrend: "average" })).toBe("");
});

it("reads and serializes model table sort preferences with defaults omitted", () => {
  expect(readAnalyticsPreferencesFromHash("#analytics?sort=duration_p95_ms")).toEqual({
    ...DEFAULT_ANALYTICS, modelSort: { key: "duration_p95_ms", direction: "descending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?sort=duration_p95_ms&dir=asc")).toEqual({
    ...DEFAULT_ANALYTICS, modelSort: { key: "duration_p95_ms", direction: "ascending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?sort=requests&dir=asc")).toEqual({
    ...DEFAULT_ANALYTICS, modelSort: { key: "requests", direction: "ascending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?dir=asc")).toEqual({
    ...DEFAULT_ANALYTICS, modelSort: { key: "requests", direction: "ascending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?path_sort=cache_hit_rate&path_dir=asc")).toEqual({
    ...DEFAULT_ANALYTICS, modelPathSort: { key: "cache_hit_rate", direction: "ascending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?path_sort=average_duration_ms")).toEqual({
    ...DEFAULT_ANALYTICS, modelPathSort: { key: "average_duration_ms", direction: "descending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?sort=unknown&dir=up")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?path_sort=nope&path_dir=sideways")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?preset=7d&sort=unknown")).toEqual({
    ...DEFAULT_ANALYTICS, preset: "7d"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?endpoint_sort=duration_p95_ms&endpoint_dir=asc")).toEqual({
    ...DEFAULT_ANALYTICS, endpointSort: { key: "duration_p95_ms", direction: "ascending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?endpoint_sort=average_first_token_ms")).toEqual({
    ...DEFAULT_ANALYTICS, endpointSort: { key: "average_first_token_ms", direction: "descending" }
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?endpoint_sort=nope&endpoint_dir=sideways")).toBeNull();

  const sorted = {
    ...DEFAULT_ANALYTICS,
    modelSort: { key: "duration_p95_ms" as const, direction: "ascending" as const },
    modelPathSort: { key: "cache_hit_rate" as const, direction: "descending" as const }
  };
  expect(analyticsPreferencesQuery(sorted)).toBe("sort=duration_p95_ms&dir=asc&path_sort=cache_hit_rate");
  expect(analyticsPreferencesHash(sorted, "#analytics")).toBe("#analytics?sort=duration_p95_ms&dir=asc&path_sort=cache_hit_rate");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(sorted, "#analytics")!)).toEqual(sorted);
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, modelSort: { key: "requests", direction: "ascending" } })).toBe("sort=requests&dir=asc");
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, modelPathSort: { key: "requests", direction: "ascending" } })).toBe("path_sort=requests&path_dir=asc");
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, endpointSort: { key: "requests", direction: "ascending" } })).toBe("endpoint_sort=requests&endpoint_dir=asc");
  const withEndpoints = {
    ...DEFAULT_ANALYTICS,
    modelPathSort: { key: "cache_hit_rate" as const, direction: "ascending" as const },
    endpointSort: { key: "duration_p95_ms" as const, direction: "ascending" as const }
  };
  expect(analyticsPreferencesQuery(withEndpoints)).toBe("path_sort=cache_hit_rate&path_dir=asc&endpoint_sort=duration_p95_ms&endpoint_dir=asc");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(withEndpoints, "#analytics")!)).toEqual(withEndpoints);
  const withTrend = {
    ...DEFAULT_ANALYTICS,
    latencyTrend: "p95" as const,
    modelSort: { key: "first_token_p95_ms" as const, direction: "descending" as const }
  };
  expect(analyticsPreferencesQuery(withTrend)).toBe("trend=p95&sort=first_token_p95_ms");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(withTrend, "#analytics")!)).toEqual(withTrend);
});

it("reads and serializes usage preferences against the default range", () => {
  const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
  const defaultSort = { key: "requests" as const, direction: "descending" as const };
  expect(readUsagePreferencesFromHash("#analytics?from=2026-12-01")).toBeNull();
  expect(readUsagePreferencesFromHash("#usage")).toBeNull();
  expect(readUsagePreferencesFromHash("#usage?from=2026-12-10&to=2026-12-01")).toBeNull();
  expect(readUsagePreferencesFromHash("#usage?granularity=hour&endpoint=total_tokens")).toEqual({
    ...defaults, granularity: "hour", endpointMeasure: "total_tokens", modelSort: defaultSort
  });
  const custom = {
    from: "2026-12-01", to: "2026-12-07", granularity: "hour" as const,
    endpointMeasure: "total_tokens" as const, modelSort: defaultSort, routeFilter: "all" as const
  };
  expect(usagePreferencesQuery(custom)).toBe("from=2026-12-01&to=2026-12-07&granularity=hour&endpoint=total_tokens");
  expect(usagePreferencesHash({ ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort }, "#usage")).toBe("#usage");
  expect(usagePreferencesHash(custom, "#usage")).toBe("#usage?from=2026-12-01&to=2026-12-07&granularity=hour&endpoint=total_tokens");
  expect(usagePreferencesHash(custom, "#analytics")).toBeNull();
  expect(readUsagePreferencesFromHash(usagePreferencesHash(custom, "#usage")!)).toEqual(custom);
});

it("reads and serializes the usage model table sort with defaults omitted", () => {
  const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
  const defaultSort = { key: "requests" as const, direction: "descending" as const };
  expect(readUsagePreferencesFromHash("#usage?model_sort=total_tokens")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests",
    modelSort: { key: "total_tokens", direction: "descending" }
  });
  expect(readUsagePreferencesFromHash("#usage?model_sort=cache_hit_rate&model_dir=asc")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests",
    modelSort: { key: "cache_hit_rate", direction: "ascending" }
  });
  expect(readUsagePreferencesFromHash("#usage?model_sort=average_generation_tps&model_dir=asc")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests",
    modelSort: { key: "average_generation_tps", direction: "ascending" }
  });
  expect(readUsagePreferencesFromHash("#usage?model_dir=asc")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests",
    modelSort: { key: "requests", direction: "ascending" }
  });
  expect(readUsagePreferencesFromHash("#usage?model_sort=unknown&model_dir=sideways")).toBeNull();
  expect(usagePreferencesQuery({
    ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort
  })).toBe("");
  const sorted = {
    ...defaults, granularity: "hour" as const, endpointMeasure: "requests" as const,
    modelSort: { key: "output_tokens" as const, direction: "ascending" as const }
  };
  expect(usagePreferencesQuery(sorted)).toBe("granularity=hour&model_sort=output_tokens&model_dir=asc");
  expect(usagePreferencesHash(sorted, "#usage")).toBe("#usage?granularity=hour&model_sort=output_tokens&model_dir=asc");
  expect(readUsagePreferencesFromHash(usagePreferencesHash(sorted, "#usage")!)).toEqual(sorted);
  expect(usagePreferencesQuery({
    ...defaults, granularity: "day", endpointMeasure: "requests",
    modelSort: { key: "requests", direction: "ascending" }
  })).toBe("model_sort=requests&model_dir=asc");
  const bySpeed = {
    ...defaults, granularity: "day" as const, endpointMeasure: "requests" as const,
    modelSort: { key: "average_generation_tps" as const, direction: "descending" as const }
  };
  expect(usagePreferencesQuery(bySpeed)).toBe("model_sort=average_generation_tps");
  expect(readUsagePreferencesFromHash(usagePreferencesHash(bySpeed, "#usage")!)).toEqual(bySpeed);
});

it("round-trips a route filter through the analytics and usage hashes", () => {
  expect(readAnalyticsPreferencesFromHash("#analytics?route=claude")).toEqual({
    ...DEFAULT_ANALYTICS, routeFilter: "claude"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?route=unknown")).toBeNull();
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, routeFilter: "compact" })).toBe("route=compact");
  expect(analyticsPreferencesQuery(DEFAULT_ANALYTICS)).toBe("");
  const scoped = { ...DEFAULT_ANALYTICS, preset: "7d" as const, routeFilter: "primary" as const };
  expect(analyticsPreferencesHash(scoped, "#analytics")).toBe("#analytics?preset=7d&route=primary");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(scoped, "#analytics")!)).toEqual(scoped);

  const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
  const defaultSort = { key: "requests" as const, direction: "descending" as const };
  expect(readUsagePreferencesFromHash("#usage?route=claude")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort, routeFilter: "claude"
  });
  expect(readUsagePreferencesFromHash("#usage?route=unknown")).toBeNull();
  const usageScoped = {
    ...defaults, granularity: "day" as const, endpointMeasure: "requests" as const,
    modelSort: defaultSort, routeFilter: "claude" as const
  };
  expect(usagePreferencesQuery(usageScoped)).toBe("route=claude");
  expect(usagePreferencesHash(usageScoped, "#usage")).toBe("#usage?route=claude");
  expect(readUsagePreferencesFromHash(usagePreferencesHash(usageScoped, "#usage")!)).toEqual(usageScoped);
});

it("round-trips a Claude scene filter through the analytics and usage hashes", () => {
  expect(readAnalyticsPreferencesFromHash("#analytics?scene=background")).toEqual({
    ...DEFAULT_ANALYTICS, sceneFilter: "background"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?scene=unknown")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?scene=all")).toEqual({
    ...DEFAULT_ANALYTICS, sceneFilter: "all"
  });
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, sceneFilter: "background" })).toBe("scene=background");
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, sceneFilter: "all" })).toBe("");
  const scoped = { ...DEFAULT_ANALYTICS, preset: "7d" as const, routeFilter: "claude" as const, sceneFilter: "web_search" as const };
  expect(analyticsPreferencesHash(scoped, "#analytics")).toBe("#analytics?preset=7d&route=claude&scene=web_search");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(scoped, "#analytics")!)).toEqual(scoped);

  const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
  const defaultSort = { key: "requests" as const, direction: "descending" as const };
  expect(readUsagePreferencesFromHash("#usage?scene=background")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort, sceneFilter: "background"
  });
  expect(readUsagePreferencesFromHash("#usage?scene=unknown")).toBeNull();
  const usageScoped = {
    ...defaults, granularity: "day" as const, endpointMeasure: "requests" as const,
    modelSort: defaultSort, sceneFilter: "background" as const
  };
  expect(usagePreferencesQuery(usageScoped)).toBe("scene=background");
  expect(usagePreferencesHash(usageScoped, "#usage")).toBe("#usage?scene=background");
  expect(readUsagePreferencesFromHash(usagePreferencesHash(usageScoped, "#usage")!)).toEqual(usageScoped);
});

it("round-trips a request status filter through the analytics and usage hashes", () => {
  expect(readAnalyticsPreferencesFromHash("#analytics?status=error")).toEqual({
    ...DEFAULT_ANALYTICS, statusFilter: "error"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?status=unknown")).toBeNull();
  expect(readAnalyticsPreferencesFromHash("#analytics?status=all")).toEqual({
    ...DEFAULT_ANALYTICS, statusFilter: "all"
  });
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, statusFilter: "error" })).toBe("status=error");
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, statusFilter: "all" })).toBe("");
  const scoped = { ...DEFAULT_ANALYTICS, preset: "7d" as const, routeFilter: "claude" as const, statusFilter: "error" as const };
  expect(analyticsPreferencesHash(scoped, "#analytics")).toBe("#analytics?preset=7d&route=claude&status=error");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(scoped, "#analytics")!)).toEqual(scoped);

  const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
  const defaultSort = { key: "requests" as const, direction: "descending" as const };
  expect(readUsagePreferencesFromHash("#usage?status=error")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort, statusFilter: "error"
  });
  expect(readUsagePreferencesFromHash("#usage?status=unknown")).toBeNull();
  const usageScoped = {
    ...defaults, granularity: "day" as const, endpointMeasure: "requests" as const,
    modelSort: defaultSort, statusFilter: "error" as const
  };
  expect(usagePreferencesQuery(usageScoped)).toBe("status=error");
  expect(usagePreferencesHash(usageScoped, "#usage")).toBe("#usage?status=error");
  expect(readUsagePreferencesFromHash(usagePreferencesHash(usageScoped, "#usage")!)).toEqual(usageScoped);
});

it("round-trips a response model filter through the analytics and usage hashes", () => {
  expect(readAnalyticsPreferencesFromHash("#analytics?model=alpha")).toEqual({
    ...DEFAULT_ANALYTICS, modelFilter: "alpha"
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?model=")).toEqual({
    ...DEFAULT_ANALYTICS, modelFilter: null
  });
  expect(readAnalyticsPreferencesFromHash("#analytics?preset=7d")).toEqual({
    ...DEFAULT_ANALYTICS, preset: "7d"
  });
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, modelFilter: "alpha" })).toBe("model=alpha");
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, modelFilter: null })).toBe("model=");
  expect(analyticsPreferencesQuery({ ...DEFAULT_ANALYTICS, modelFilter: undefined })).toBe("");
  const scoped = { ...DEFAULT_ANALYTICS, preset: "7d" as const, routeFilter: "claude" as const, modelFilter: "alpha" };
  expect(analyticsPreferencesHash(scoped, "#analytics")).toBe("#analytics?preset=7d&route=claude&model=alpha");
  expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(scoped, "#analytics")!)).toEqual(scoped);

  const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
  const defaultSort = { key: "requests" as const, direction: "descending" as const };
  expect(readUsagePreferencesFromHash("#usage?model=alpha")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort, modelFilter: "alpha"
  });
  expect(readUsagePreferencesFromHash("#usage?model=")).toEqual({
    ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort, modelFilter: null
  });
  const usageScoped = {
    ...defaults, granularity: "day" as const, endpointMeasure: "requests" as const,
    modelSort: defaultSort, modelFilter: "alpha" as const
  };
  expect(usagePreferencesQuery(usageScoped)).toBe("model=alpha");
  expect(usagePreferencesHash(usageScoped, "#usage")).toBe("#usage?model=alpha");
  expect(readUsagePreferencesFromHash(usagePreferencesHash(usageScoped, "#usage")!)).toEqual(usageScoped);
});

it("writes preferences with replaceState and leaves other pages alone", () => {
  window.history.replaceState({ marker: 1 }, "", "/#analytics");
  writeAnalyticsPreferencesToHash({ ...DEFAULT_ANALYTICS, preset: "7d" });
  expect(window.location.hash).toBe("#analytics?preset=7d");
  expect(window.history.state).toEqual({ marker: 1 });
  writeAnalyticsPreferencesToHash(DEFAULT_ANALYTICS);
  expect(window.location.hash).toBe("#analytics");

  window.history.replaceState(null, "", "/#usage");
  const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
  const defaultSort = { key: "requests" as const, direction: "descending" as const };
  writeUsagePreferencesToHash({ ...defaults, granularity: "hour", endpointMeasure: "requests", modelSort: defaultSort });
  expect(window.location.hash).toBe("#usage?granularity=hour");
  writeUsagePreferencesToHash({ ...defaults, granularity: "day", endpointMeasure: "requests", modelSort: defaultSort });
  expect(window.location.hash).toBe("#usage");

  window.history.replaceState(null, "", "/#logs?route=claude");
  writeAnalyticsPreferencesToHash({ ...DEFAULT_ANALYTICS, preset: "30d" });
  writeUsagePreferencesToHash({ from: "2026-12-01", to: "2026-12-07", granularity: "day", endpointMeasure: "requests", modelSort: defaultSort, routeFilter: "all" });
  expect(window.location.hash).toBe("#logs?route=claude");
});

it("mirrors preferences into the hash only while their page is open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let setPage: (page: StudioPage) => void = () => undefined;
  let setAnalytics: (value: AnalyticsPreferences | null) => void = () => undefined;
  let setUsage: (value: UsagePreferences | null) => void = () => undefined;
  function Harness() {
    const [page, changePage] = useState<StudioPage>("analytics");
    const [analytics, changeAnalytics] = useState<AnalyticsPreferences | null>(null);
    const [usage, changeUsage] = useState<UsagePreferences | null>(null);
    setPage = changePage;
    setAnalytics = changeAnalytics;
    setUsage = changeUsage;
    useAnalyticsPreferencesUrl(page, analytics, usage);
    return <div>{page}</div>;
  }
  try {
    window.history.replaceState(null, "", "/#analytics");
    await act(async () => { root.render(<Harness />); });
    expect(window.location.hash).toBe("#analytics");

    await act(async () => { setAnalytics({ ...DEFAULT_ANALYTICS, preset: "7d" }); });
    expect(window.location.hash).toBe("#analytics?preset=7d");

    // Navigating away clears the hash through pushState; the effect must not rewrite it.
    window.history.replaceState(null, "", "/#logs");
    await act(async () => { setPage("logs"); });
    expect(window.location.hash).toBe("#logs");

    await act(async () => { setPage("usage"); });
    window.history.replaceState(null, "", "/#usage");
    const defaults = { ...defaultUsageDates(), routeFilter: "all" as const };
    await act(async () => { setUsage({
      ...defaults, granularity: "hour", endpointMeasure: "total_tokens",
      modelSort: { key: "requests", direction: "descending" }
    }); });
    expect(window.location.hash).toBe("#usage?granularity=hour&endpoint=total_tokens");
  } finally {
    await act(async () => root.unmount());
  }
});
