// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import * as analyticsCsv from "../src/ui/analytics/analytics-csv.js";
import { AnalyticsDashboardPage, type AnalyticsPreferences } from "../src/ui/analytics/AnalyticsDashboardPage.js";
import type { LogStatsMetric, LogStatsSnapshot, LogStatsSummary } from "../src/shared/types.js";

class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function metric(overrides: Partial<LogStatsMetric> = {}): LogStatsMetric {
  return {
    requests: 0, normal_requests: 0, error_requests: 0, usage_observed_requests: 0,
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
    reasoning_tokens: 0, total_tokens: 0, average_duration_ms: null, average_first_token_ms: null,
    average_post_first_token_ms: null,
    average_generation_tps: null,
    ...overrides
  };
}

function snapshot(trend: LogStatsSnapshot["trend"]): LogStatsSnapshot {
  const summary: LogStatsSummary = {
    ...metric({ requests: 3, normal_requests: 2, error_requests: 1 }),
    duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
    post_first_token_p50_ms: null, post_first_token_p95_ms: null,
    generation_p50_tps: null, generation_p95_tps: null,
    duration_samples: 0, first_token_samples: 0, post_first_token_samples: 0, generation_samples: 0,
    average_rpm: 0, average_tpm: 0
  };
  return {
    generated_at: "2026-08-07T03:00:00.000Z",
    range: { from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T01:00:00.000Z" },
    retained_range: { oldest_at: null, newest_at: null },
    summary,
    trend,
    by_route: [],
    by_host: [],
    by_model: [],
    by_endpoint: [],
    by_status: [],
    by_credential: [],
    by_outcome: [], by_result_category: [], by_scene: [], by_profile: [], scene_trend: [],
    by_error: [],
    search_recovery: { requests: 0, success_requests: 0, failed_requests: 0, running_requests: 0, searches: 0, reasons: [], providers: [] },
    duration_histogram: [],
    first_token_histogram: [],
    post_first_token_histogram: [],
    generation_tps_histogram: [],
    slowest_requests: [],
    slowest_first_token_requests: [],
    slowest_post_first_token_requests: [],
    slowest_generation_requests: [],
    model_mappings: [],
    overview: null
  };
}

function preferences(overrides: Partial<AnalyticsPreferences> = {}): AnalyticsPreferences {
  return {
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
    routeFilter: "all",
    ...overrides
  };
}

function panel(container: HTMLElement, title: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>(".analytics-panel")]
    .find((element) => element.querySelector("h3")?.textContent === title);
  expect(found).not.toBeUndefined();
  return found!;
}

async function renderDashboard(data: LogStatsSnapshot, onOpenLogs: (filter: unknown) => void, prefs: AnalyticsPreferences | null = null) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", Observer);
  vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <AnalyticsDashboardPage
      preferences={prefs}
      onPreferencesChange={() => undefined}
      onNavigate={() => undefined}
      onOpenLogs={onOpenLogs}
    />
  ));
  return { container, root };
}

describe("analytics trend drilldown", () => {
  it("opens the selected hour from every trend chart while keeping route, scene and profile scope", async () => {
    const data = snapshot([
      {
        bucket_start: "2026-08-07T00:00:00.000Z",
        ...metric({
          requests: 3,
          normal_requests: 2,
          error_requests: 1,
          total_tokens: 300,
          average_duration_ms: 1200,
          average_generation_tps: 50
        })
      }
    ]);
    // A calendar-day stats query can carry calendar_tz; an hourly bucket
    // drilldown must not leak that zone into the log time window.
    data.range = {
      ...data.range,
      calendar_tz: "Asia/Shanghai",
      route: "claude",
      scene: "default",
      profile_id: "profile-a"
    };
    const onOpenLogs = vi.fn();
    const { container, root } = await renderDashboard(data, onOpenLogs);
    try {
      expect([...container.querySelectorAll(".analytics-panel h3")].map((heading) => heading.textContent))
        .toEqual(expect.arrayContaining(["请求趋势", "Token 趋势", "响应耗时趋势", "生成速度趋势"]));
      const trendButtons = [...container.querySelectorAll<HTMLButtonElement>(".analytics-trend-open")];
      expect(trendButtons).toHaveLength(4);
      for (const button of trendButtons) {
        expect(button.textContent).toBe("查看该时段日志");
        expect(button.getAttribute("aria-label")).toMatch(/^查看 .+ 的请求日志$/);
      }
      await act(async () => { panel(container, "请求趋势").querySelector<HTMLButtonElement>(".analytics-trend-open")!.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({
        from: "2026-08-07T00:00:00.000Z",
        to: "2026-08-07T01:00:00.000Z",
        route: "claude",
        scene: "default",
        profile_id: "profile-a"
      });
      await act(async () => { panel(container, "响应耗时趋势").querySelector<HTMLButtonElement>(".analytics-trend-open")!.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({
        from: "2026-08-07T00:00:00.000Z",
        to: "2026-08-07T01:00:00.000Z",
        route: "claude",
        scene: "default",
        profile_id: "profile-a"
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("exports the current dashboard trend buckets as CSV", async () => {
    const data = snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 1, normal_requests: 1, average_duration_ms: 1000 }) }
    ]);
    const download = vi.spyOn(analyticsCsv, "downloadTrendCsv").mockImplementation(() => undefined);
    const { container, root } = await renderDashboard(data, vi.fn());
    try {
      const button = container.querySelector<HTMLButtonElement>(".analytics-trend-export")!;
      expect(button.textContent).toBe("导出趋势 CSV");
      expect(button.disabled).toBe(false);
      await act(async () => { button.click(); });
      expect(download).toHaveBeenCalledTimes(1);
      expect(download.mock.calls[0][0]).toHaveLength(1);
      expect(download.mock.calls[0][0][0].key).toBe("2026-08-07T00:00:00.000Z");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("disables the trend export while no snapshot is loaded", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: null, preset: null, loading: true, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={vi.fn()}
        />
      ));
      expect(container.querySelector<HTMLButtonElement>(".analytics-trend-export")!.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens a local calendar day for daily trend buckets and keeps an unrecorded profile filter", async () => {
    const data = snapshot([]);
    data.range = { ...analyticsData.dateInputsToRange("2026-08-01", "2026-08-07"), profile_id: null };
    data.daily_trend = [
      { date: "2026-08-06", ...metric({ requests: 2 }) },
      { date: "2026-08-07", ...metric({ requests: 1 }) }
    ];
    const onOpenLogs = vi.fn();
    const { container, root } = await renderDashboard(data, onOpenLogs, preferences({ preset: "7d" }));
    try {
      const requestPanel = panel(container, "请求趋势");
      expect(requestPanel.querySelector(".analytics-panel-meta")?.textContent).toBe("按天");
      await act(async () => { requestPanel.querySelector<HTMLButtonElement>(".analytics-trend-open")!.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({
        from: new Date(2026, 7, 7, 0, 0, 0).toISOString(),
        to: new Date(2026, 7, 8, 0, 0, 0).toISOString(),
        calendar_tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        profile_id: null
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
