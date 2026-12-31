// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import { AnalyticsDashboardPage, type AnalyticsPreferences } from "../src/ui/analytics/AnalyticsDashboardPage.js";
import type { LogStatsMetric, LogStatsSnapshot, LogStatsSummary } from "../src/shared/types.js";

class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.useRealTimers();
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
    range: { from: "2026-12-27T00:00:00.000Z", to: "2026-12-28T00:00:00.000Z" },
    retained_range: { oldest_at: null, newest_at: null },
    summary,
    trend: [],
    by_route: [], by_host: [], by_model: [], by_endpoint: [], by_status: [], by_credential: [],
    by_outcome: [], by_result_category: [], by_scene: [], by_profile: [], scene_trend: [], by_error: [],
    search_recovery: { requests: 0, success_requests: 0, failed_requests: 0, running_requests: 0, searches: 0, reasons: [], providers: [] },
    duration_histogram: [], first_token_histogram: [], post_first_token_histogram: [], generation_tps_histogram: [],
    slowest_requests: [], slowest_first_token_requests: [], slowest_post_first_token_requests: [], slowest_generation_requests: [],
    model_mappings: [], overview: null
  };
}

const BASE: AnalyticsPreferences = {
  preset: "24h", sourceDimension: "platform", sourceMeasure: "requests", modelMeasure: "requests", customRange: null,
  latencyTrend: "average",
  speedTrend: "average",
  modelSort: { key: "requests", direction: "descending" },
  modelPathSort: { key: "requests", direction: "descending" },
  endpointSort: { key: "requests", direction: "descending" },
  routeFilter: "all"
};

describe("dashboard custom range controls", () => {
  it("applies calendar days from the header picker and clears them on a preset click", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 28, 12, 0, 0));
    const stats = vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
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
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ compare: "previous" }));
      const trigger = container.querySelector<HTMLButtonElement>(".usage-date-trigger")!;
      expect(trigger.textContent).toContain("自定义日期");
      expect(trigger.classList.contains("is-active")).toBe(false);

      await act(async () => { trigger.click(); });
      const panel = document.body.querySelector<HTMLElement>(".usage-date-popover")!;
      expect(panel).not.toBeNull();
      const todayPreset = [...panel.querySelectorAll<HTMLButtonElement>(".usage-date-presets button")]
        .find((button) => button.textContent === "今天")!;
      await act(async () => { todayPreset.click(); });
      const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "应用")!;
      await act(async () => { apply.click(); });

      expect(changes[changes.length - 1]).toEqual({ ...BASE, customRange: { from: "2026-12-28", to: "2026-12-28" } });
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange("2026-12-28", "2026-12-28"),
        expect.objectContaining({ compare: "previous" })
      );
      const activeTrigger = container.querySelector<HTMLButtonElement>(".usage-date-trigger")!;
      expect(activeTrigger.classList.contains("is-active")).toBe(true);
      expect(activeTrigger.textContent).toContain("2026/12/28 - 12/28");
      expect(container.textContent).toContain("历史范围 · 12/28");
      expect(container.querySelector(".error-banner")).toBeNull();

      const weekButton = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="历史统计范围"] button')]
        .find((button) => button.textContent === "7 天")!;
      await act(async () => { weekButton.click(); });
      expect(changes[changes.length - 1]).toEqual({ ...BASE, preset: "7d", customRange: null });
      expect(stats).toHaveBeenLastCalledWith("7d", expect.objectContaining({ compare: "previous" }));
      const clearedTrigger = container.querySelector<HTMLButtonElement>(".usage-date-trigger")!;
      expect(clearedTrigger.textContent).toContain("自定义日期");
      expect(clearedTrigger.classList.contains("is-active")).toBe(false);
      expect(container.textContent).toContain("历史范围 · 7 天");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
