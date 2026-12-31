// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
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

function snapshot(): LogStatsSnapshot {
  const summary: LogStatsSummary = {
    ...metric({ requests: 2 }),
    duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
    post_first_token_p50_ms: null, post_first_token_p95_ms: null,
    generation_p50_tps: null, generation_p95_tps: null,
    duration_samples: 0, first_token_samples: 0, post_first_token_samples: 0, generation_samples: 0,
    average_rpm: 0, average_tpm: 0
  };
  return {
    generated_at: "2026-12-28T03:00:00.000Z",
    range: { from: "2026-12-28T00:00:00.000Z", to: "2026-12-28T03:00:00.000Z" },
    retained_range: { oldest_at: null, newest_at: null },
    summary,
    trend: [{
      bucket_start: "2026-12-28T00:00:00.000Z",
      ...metric({
        requests: 2,
        average_duration_ms: 1_500,
        average_first_token_ms: 400,
        average_post_first_token_ms: 900
      }),
      duration_p50_ms: 1_200, duration_p95_ms: 2_000,
      first_token_p50_ms: 300, first_token_p95_ms: 600,
      post_first_token_p50_ms: 800, post_first_token_p95_ms: 1_400
    }],
    by_route: [], by_host: [], by_model: [], by_endpoint: [], by_status: [], by_credential: [],
    by_outcome: [], by_result_category: [], by_scene: [], by_profile: [], scene_trend: [], by_error: [],
    search_recovery: { requests: 0, success_requests: 0, failed_requests: 0, running_requests: 0, searches: 0, reasons: [], providers: [] },
    duration_histogram: [], first_token_histogram: [], post_first_token_histogram: [], generation_tps_histogram: [],
    slowest_requests: [], slowest_first_token_requests: [], slowest_post_first_token_requests: [], slowest_generation_requests: [],
    model_mappings: [], overview: null
  };
}

const BASE: AnalyticsPreferences = {
  preset: "24h", sourceDimension: "platform", sourceMeasure: "requests", modelMeasure: "requests",
  customRange: null, latencyTrend: "average", speedTrend: "average",
  modelSort: { key: "requests", direction: "descending" },
  modelPathSort: { key: "requests", direction: "descending" },
  endpointSort: { key: "requests", direction: "descending" },
  routeFilter: "all"
};

describe("dashboard duration trend statistic switch", () => {
  it("switches the trend chart between average, P50 and P95 through preferences", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data: snapshot(), preset: null, loading: false, error: null, refresh: vi.fn()
    });
    const changes: AnalyticsPreferences[] = [];
    function Harness() {
      const [preferences, setPreferences] = useState<AnalyticsPreferences>(BASE);
      return (
        <AnalyticsDashboardPage
          preferences={preferences}
          onPreferencesChange={(next) => { changes.push(next); setPreferences(next); }}
          onNavigate={() => undefined}
          onOpenLogs={() => undefined}
        />
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<Harness />); });
      const panel = () => [...container.querySelectorAll(".analytics-panel")]
        .find((item) => item.querySelector("h3")?.textContent === "响应耗时趋势")!;
      const chartText = () => panel().querySelector(".analytics-chart-wrap")?.textContent ?? "";
      const group = () => panel().querySelector('[aria-label="耗时趋势统计"]')!;
      const button = (label: string) => [...group().querySelectorAll<HTMLButtonElement>("button")]
        .find((item) => item.textContent === label)!;

      expect(chartText()).toContain("平均总耗时");
      expect(chartText()).toContain("1.50s");

      await act(async () => { button("P95").click(); });
      expect(changes[changes.length - 1]).toEqual({ ...BASE, latencyTrend: "p95" });
      expect(button("P95").classList.contains("is-active")).toBe(true);
      expect(button("P95").getAttribute("aria-pressed")).toBe("true");
      expect(chartText()).toContain("总耗时 P95");
      expect(chartText()).toContain("P95 2.00s");
      expect(chartText()).not.toContain("平均总耗时");

      await act(async () => { button("P50").click(); });
      expect(changes[changes.length - 1]).toEqual({ ...BASE, latencyTrend: "p50" });
      expect(chartText()).toContain("总耗时 P50");
      expect(chartText()).toContain("P50 1.20s");

      await act(async () => { button("平均").click(); });
      expect(changes[changes.length - 1]).toEqual({ ...BASE, latencyTrend: "average" });
      expect(chartText()).toContain("平均总耗时");
      expect(chartText()).toContain("1.50s");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
