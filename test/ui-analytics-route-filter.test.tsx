// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import { AnalyticsDashboardPage, type AnalyticsPreferences } from "../src/ui/analytics/AnalyticsDashboardPage.js";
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

const BASE_ANALYTICS: AnalyticsPreferences = {
  preset: "24h", sourceDimension: "platform", sourceMeasure: "requests", modelMeasure: "requests", customRange: null,
  latencyTrend: "average", speedTrend: "average",
  modelSort: { key: "requests", direction: "descending" },
  modelPathSort: { key: "requests", direction: "descending" },
  endpointSort: { key: "requests", direction: "descending" },
  routeFilter: "all"
};

const USAGE_DATES = { from: "2026-08-01", to: "2026-08-07" };
const BASE_USAGE: UsagePreferences = {
  ...USAGE_DATES, granularity: "day", endpointMeasure: "requests",
  modelSort: { key: "requests", direction: "descending" }, routeFilter: "all"
};

function button(root: ParentNode, label: string): HTMLButtonElement {
  const target = [...root.querySelectorAll("button")].find((item) => item.textContent === label);
  expect(target, label).toBeDefined();
  return target as HTMLButtonElement;
}

async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return { container, root };
}

describe("analytics route filter", () => {
  it("scopes the dashboard request and headings to the selected route", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const stats = vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data: snapshot(), preset: "24h", loading: false, error: null, refresh: vi.fn()
    });
    const changes: AnalyticsPreferences[] = [];
    function Harness() {
      const [preferences, setPreferences] = useState<AnalyticsPreferences>(BASE_ANALYTICS);
      return <AnalyticsDashboardPage
        preferences={preferences}
        onPreferencesChange={(next) => { changes.push(next); setPreferences(next); }}
        onNavigate={() => undefined}
        onOpenLogs={() => undefined}
      />;
    }
    const { container, root } = await mount(<Harness />);
    try {
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ route: undefined }));
      const group = container.querySelector('[aria-label="通道筛选"]')!;
      expect([...group.querySelectorAll("button")].map((item) => item.textContent))
        .toEqual(["全部通道", "普通", "压缩", "Claude"]);
      expect(button(group, "全部通道").getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).not.toContain("仅统计");
      await act(async () => button(group, "Claude").click());
      expect(changes.at(-1)?.routeFilter).toBe("claude");
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ route: "claude" }));
      expect(button(group, "Claude").getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).toContain("历史范围 · 24 小时 · Claude 通道");
      expect(container.textContent).toContain("近 5 分钟 · 采样快照 · Claude 通道");
      expect(container.textContent).toContain("仅统计 Claude 通道 · 下钻日志自动带上通道筛选");
      await act(async () => button(group, "全部通道").click());
      expect(changes.at(-1)?.routeFilter).toBe("all");
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ route: undefined }));
      expect(container.textContent).not.toContain("仅统计");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("carries the route into dashboard log drilldowns", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.range = { ...data.range, route: "claude" };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: "24h", loading: false, error: null, refresh: vi.fn()
    });
    const onOpenLogs = vi.fn();
    const { container, root } = await mount(<AnalyticsDashboardPage
      preferences={{ ...BASE_ANALYTICS, routeFilter: "claude" }}
      onPreferencesChange={() => undefined}
      onNavigate={() => undefined}
      onOpenLogs={onOpenLogs}
    />);
    try {
      await act(async () => button(container, "查看该统计范围日志").click());
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, route: "claude" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("scopes the usage page request to the selected route and gates export until it loads", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.range = analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to);
    const stats = vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: null, loading: false, error: null, refresh: vi.fn()
    });
    const changes: UsagePreferences[] = [];
    function Harness() {
      const [preferences, setPreferences] = useState<UsagePreferences>(BASE_USAGE);
      return <UsageAnalyticsPage
        preferences={preferences}
        onPreferencesChange={(next) => { changes.push(next); setPreferences(next); }}
        onNavigate={() => undefined}
        onOpenLogs={() => undefined}
      />;
    }
    const { container, root } = await mount(<Harness />);
    try {
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to),
        expect.objectContaining({ view: "usage", route: undefined })
      );
      expect(button(container, "导出 CSV").disabled).toBe(false);
      const group = container.querySelector('[aria-label="通道筛选"]')!;
      expect([...group.querySelectorAll("button")].map((item) => item.textContent))
        .toEqual(["全部通道", "普通", "压缩", "Claude"]);
      await act(async () => button(group, "Claude").click());
      expect(changes.at(-1)?.routeFilter).toBe("claude");
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to),
        expect.objectContaining({ view: "usage", route: "claude" })
      );
      // The loaded snapshot is unscoped: the notice shows and export stays blocked.
      expect(container.querySelector(".usage-range-notice")).not.toBeNull();
      expect(button(container, "导出 CSV").disabled).toBe(true);

      const scoped = snapshot();
      scoped.range = { ...analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to), route: "claude" };
      scoped.trend = [{ bucket_start: "2026-08-01T00:00:00.000Z", ...metric({ requests: 1 }) }];
      stats.mockReturnValue({ data: scoped, preset: null, loading: false, error: null, refresh: vi.fn() });
      await act(async () => button(group, "Claude").click());
      expect(container.querySelector(".usage-range-notice")).toBeNull();
      expect(button(container, "导出 CSV").disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
