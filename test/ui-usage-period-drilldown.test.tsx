// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import { UsageAnalyticsPage, type UsagePreferences } from "../src/ui/analytics/UsageAnalyticsPage.js";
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
    ...metric({ requests: 1, normal_requests: 1, error_requests: 0, input_tokens: 100, total_tokens: 100 }),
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

function preferences(overrides: Partial<UsagePreferences> = {}): UsagePreferences {
  return {
    from: "2026-08-07",
    to: "2026-08-07",
    granularity: "day",
    endpointMeasure: "requests",
    modelSort: { key: "requests", direction: "descending" },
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

async function renderUsage(data: LogStatsSnapshot, onOpenLogs: (filter: unknown) => void, prefs: UsagePreferences) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", Observer);
  vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <UsageAnalyticsPage
      preferences={prefs}
      onPreferencesChange={() => undefined}
      onNavigate={() => undefined}
      onOpenLogs={onOpenLogs}
    />
  ));
  return { container, root };
}

describe("usage period drilldown", () => {
  it("drills into one hour from the period table and Token trend chart without leaking calendar_tz", async () => {
    const data = snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 1, normal_requests: 1, input_tokens: 100, total_tokens: 100 }) }
    ]);
    data.range = { ...analyticsData.dateInputsToRange("2026-08-07", "2026-08-07"), route: "claude", scene: "default", profile_id: "profile-a" };
    const onOpenLogs = vi.fn();
    const { container, root } = await renderUsage(data, onOpenLogs, preferences({
      granularity: "hour",
      routeFilter: "claude",
      sceneFilter: "default",
      profileFilter: "profile-a"
    }));
    try {
      const periodPanel = panel(container, "时段明细");
      expect(periodPanel.querySelector(".analytics-panel-meta")?.textContent).toContain("点击时段查看日志");
      const rowButtons = [...periodPanel.querySelectorAll<HTMLButtonElement>(".analytics-drilldown")];
      expect(rowButtons).toHaveLength(24);
      const times = [...periodPanel.querySelectorAll("time")].map((element) => element.getAttribute("datetime")!);
      expect(rowButtons[0].getAttribute("aria-label")).toMatch(/^查看 .+ 的请求日志$/);
      await act(async () => { rowButtons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({
        from: times[0],
        to: new Date(Date.parse(times[0]) + 60 * 60 * 1000).toISOString(),
        route: "claude",
        scene: "default",
        profile_id: "profile-a"
      });

      const tokenPanel = panel(container, "Token 趋势");
      const chartButton = tokenPanel.querySelector<HTMLButtonElement>(".analytics-trend-open")!;
      expect(chartButton).not.toBeNull();
      expect(chartButton.getAttribute("aria-label")).toMatch(/^查看 .+ 的请求日志$/);
      await act(async () => { chartButton.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({
        from: times[times.length - 1],
        to: new Date(Date.parse(times[times.length - 1]) + 60 * 60 * 1000).toISOString(),
        route: "claude",
        scene: "default",
        profile_id: "profile-a"
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("drills into a local calendar day from both the period table and Token trend chart", async () => {
    const data = snapshot([]);
    data.range = { ...analyticsData.dateInputsToRange("2026-08-07", "2026-08-07"), profile_id: null };
    data.daily_trend = [
      { date: "2026-08-07", ...metric({ requests: 1, normal_requests: 1, input_tokens: 100, total_tokens: 100 }) }
    ];
    const onOpenLogs = vi.fn();
    const { container, root } = await renderUsage(data, onOpenLogs, preferences({ granularity: "day", profileFilter: null }));
    try {
      const expected = {
        from: new Date(2026, 7, 7, 0, 0, 0).toISOString(),
        to: new Date(2026, 7, 8, 0, 0, 0).toISOString(),
        calendar_tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        profile_id: null
      };
      const periodPanel = panel(container, "时段明细");
      const rowButton = periodPanel.querySelector<HTMLButtonElement>(".analytics-drilldown")!;
      expect(periodPanel.querySelectorAll("time")).toHaveLength(1);
      await act(async () => { rowButton.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith(expected);
      await act(async () => { panel(container, "Token 趋势").querySelector<HTMLButtonElement>(".analytics-trend-open")!.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith(expected);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
