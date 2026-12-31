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
    model_options: [],
    search_recovery: { requests: 0, success_requests: 0, failed_requests: 0, running_requests: 0, searches: 0, reasons: [], providers: [] },
    duration_histogram: [], first_token_histogram: [], post_first_token_histogram: [], generation_tps_histogram: [],
    slowest_requests: [], slowest_first_token_requests: [], slowest_post_first_token_requests: [], slowest_generation_requests: [],
    model_mappings: [], overview: null
  };
}

const MODEL_OPTIONS = [
  { model: "alpha", requests: 3 },
  { model: "beta", requests: 2 },
  { model: null, requests: 1 }
];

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

async function chooseStatus(container: HTMLElement, label: string) {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="状态："]')!;
  expect(trigger).not.toBeNull();
  await act(async () => { trigger.click(); });
  const option = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")]
    .find((item) => item.querySelector("strong")?.textContent === label)!;
  expect(option, label).toBeDefined();
  await act(async () => { option.click(); });
}

async function chooseModel(container: HTMLElement, label: string) {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="响应模型："]')!;
  expect(trigger).not.toBeNull();
  await act(async () => { trigger.click(); });
  const option = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")]
    .find((item) => item.querySelector("strong")?.textContent === label)!;
  expect(option, label).toBeDefined();
  await act(async () => { option.click(); });
}

describe("analytics response model filter", () => {
  it("scopes the dashboard request, hint and history title to the selected model", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.model_options = MODEL_OPTIONS;
    const stats = vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: "24h", loading: false, error: null, refresh: vi.fn()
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
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ model: undefined }));
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="响应模型：全部响应模型"]')!;
      await act(async () => { trigger.click(); });
      expect([...document.body.querySelectorAll(".custom-select-option strong")].map((item) => item.textContent))
        .toEqual(["全部响应模型", "alpha", "beta", "未识别模型"]);
      expect([...document.body.querySelectorAll(".custom-select-option .custom-select-count")].map((item) => item.textContent))
        .toEqual(["3", "2", "1"]);
      await act(async () => { trigger.click(); });
      await chooseModel(container, "alpha");
      expect(changes.at(-1)?.modelFilter).toBe("alpha");
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ model: "alpha" }));
      expect(container.querySelector('button[aria-label="响应模型：alpha"]')).not.toBeNull();
      expect(container.querySelector(".analytics-filter-hint")?.textContent)
        .toBe("仅统计 响应模型：alpha · 下钻日志自动带上筛选");

      const routeGroup = container.querySelector('[aria-label="通道筛选"]')!;
      await act(async () => button(routeGroup, "Claude").click());
      expect(changes.at(-1)).toMatchObject({ routeFilter: "claude", modelFilter: "alpha" });
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ route: "claude", model: "alpha" }));
      expect(container.querySelector(".analytics-filter-hint")?.textContent)
        .toBe("仅统计 Claude 通道 · 响应模型：alpha · 下钻日志自动带上筛选");

      await chooseStatus(container, "错误");
      expect(container.querySelector(".analytics-filter-hint")?.textContent)
        .toBe("仅统计 Claude 通道 · 状态：错误 · 响应模型：alpha · 下钻日志自动带上筛选");

      await chooseModel(container, "未识别模型");
      expect(changes.at(-1)?.modelFilter).toBeNull();
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ model: null }));
      expect(container.querySelector('button[aria-label="响应模型：未识别模型"]')).not.toBeNull();
      expect(container.querySelector(".analytics-filter-hint")?.textContent)
        .toBe("仅统计 Claude 通道 · 状态：错误 · 响应模型：未识别模型 · 下钻日志自动带上筛选");

      await chooseModel(container, "全部响应模型");
      expect(changes.at(-1)?.modelFilter).toBeUndefined();
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ model: undefined }));
      expect(container.querySelector('button[aria-label="响应模型：全部响应模型"]')).not.toBeNull();
      expect(container.querySelector(".analytics-filter-hint")?.textContent)
        .toBe("仅统计 Claude 通道 · 状态：错误 · 下钻日志自动带上筛选");

      await chooseStatus(container, "全部状态");
      expect(container.querySelector(".analytics-filter-hint")?.textContent)
        .toBe("仅统计 Claude 通道 · 下钻日志自动带上通道筛选");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps a selected model visible even when the current scope does not list it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.model_options = MODEL_OPTIONS;
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: "24h", loading: false, error: null, refresh: vi.fn()
    });
    const { container, root } = await mount(<AnalyticsDashboardPage
      preferences={{ ...BASE_ANALYTICS, modelFilter: "gamma" }}
      onPreferencesChange={() => undefined}
      onNavigate={() => undefined}
      onOpenLogs={() => undefined}
    />);
    try {
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="响应模型：gamma"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const option = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")]
        .find((item) => item.querySelector("strong")?.textContent === "gamma")!;
      expect(option).toBeDefined();
      expect(option.querySelector("small")?.textContent).toBe("当前范围未出现");
      expect(container.querySelector(".analytics-filter-hint")?.textContent)
        .toBe("仅统计 响应模型：gamma · 下钻日志自动带上筛选");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("carries the model into dashboard log drilldowns and the history title", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.range = { ...data.range, model: "alpha" };
    data.model_options = MODEL_OPTIONS;
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: "24h", loading: false, error: null, refresh: vi.fn()
    });
    const onOpenLogs = vi.fn();
    const { container, root } = await mount(<AnalyticsDashboardPage
      preferences={{ ...BASE_ANALYTICS, modelFilter: "alpha" }}
      onPreferencesChange={() => undefined}
      onNavigate={() => undefined}
      onOpenLogs={onOpenLogs}
    />);
    try {
      expect(container.textContent).toContain("历史范围 · 24 小时 · 响应模型：alpha");
      await act(async () => button(container, "查看该统计范围日志").click());
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, model: "alpha" });
    } finally {
      await act(async () => root.unmount());
    }

    const unknown = snapshot();
    unknown.range = { ...unknown.range, model: null };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data: unknown, preset: "24h", loading: false, error: null, refresh: vi.fn()
    });
    const second = await mount(<AnalyticsDashboardPage
      preferences={{ ...BASE_ANALYTICS, modelFilter: null }}
      onPreferencesChange={() => undefined}
      onNavigate={() => undefined}
      onOpenLogs={onOpenLogs}
    />);
    try {
      expect(second.container.textContent).toContain("历史范围 · 24 小时 · 响应模型：未识别模型");
      await act(async () => button(second.container, "查看该统计范围日志").click());
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...unknown.range, model: null });
    } finally {
      await act(async () => second.root.unmount());
    }
  });

  it("scopes the usage page request to the selected model and gates export until it loads", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.range = analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to);
    data.model_options = MODEL_OPTIONS;
    const stats = vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: null, loading: false, error: null, refresh: vi.fn()
    });
    const changes: UsagePreferences[] = [];
    const onOpenLogs = vi.fn();
    function Harness() {
      const [preferences, setPreferences] = useState<UsagePreferences>(BASE_USAGE);
      return <UsageAnalyticsPage
        preferences={preferences}
        onPreferencesChange={(next) => { changes.push(next); setPreferences(next); }}
        onNavigate={() => undefined}
        onOpenLogs={onOpenLogs}
      />;
    }
    const { container, root } = await mount(<Harness />);
    try {
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to),
        expect.objectContaining({ view: "usage", model: undefined })
      );
      expect(button(container, "导出 CSV").disabled).toBe(false);
      await chooseModel(container, "alpha");
      expect(changes.at(-1)?.modelFilter).toBe("alpha");
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to),
        expect.objectContaining({ view: "usage", model: "alpha" })
      );
      // The loaded snapshot is unscoped: the notice shows and export stays blocked.
      expect(container.querySelector(".usage-range-notice")).not.toBeNull();
      expect(button(container, "导出 CSV").disabled).toBe(true);

      const scoped = snapshot();
      scoped.range = { ...analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to), model: "alpha" };
      scoped.model_options = MODEL_OPTIONS;
      scoped.trend = [{ bucket_start: "2026-08-01T00:00:00.000Z", ...metric({ requests: 1 }) }];
      stats.mockReturnValue({ data: scoped, preset: null, loading: false, error: null, refresh: vi.fn() });
      await chooseModel(container, "beta");
      await chooseModel(container, "alpha");
      expect(container.querySelector(".usage-range-notice")).toBeNull();
      expect(button(container, "导出 CSV").disabled).toBe(false);
      await act(async () => button(container, "查看该统计范围日志").click());
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...scoped.range, model: "alpha" });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
