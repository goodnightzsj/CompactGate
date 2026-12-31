// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import * as analyticsCsv from "../src/ui/analytics/analytics-csv.js";
import { AnalyticsDashboardPage, type AnalyticsPreferences } from "../src/ui/analytics/AnalyticsDashboardPage.js";
import { UsageAnalyticsPage, type UsagePreferences } from "../src/ui/analytics/UsageAnalyticsPage.js";
import type { LogStatsMetric, LogStatsSnapshot, LogStatsSummary, LogUsageStatsSnapshot } from "../src/shared/types.js";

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
    ...metric({ requests: 3, normal_requests: 1, error_requests: 2 }),
    duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
    post_first_token_p50_ms: null, post_first_token_p95_ms: null,
    generation_p50_tps: null, generation_p95_tps: null,
    duration_samples: 0, first_token_samples: 0, post_first_token_samples: 0, generation_samples: 0,
    average_rpm: 0, average_tpm: 0
  };
  return {
    generated_at: "2026-08-07T03:00:00.000Z",
    range: { from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T03:00:00.000Z" },
    retained_range: { oldest_at: null, newest_at: null },
    summary,
    trend: [],
    by_route: [],
    by_host: [],
    by_model: [],
    by_endpoint: [{
      endpoint: "/responses", requests: 3, error_requests: 2, total_tokens: 0,
      average_duration_ms: 1_200, average_first_token_ms: null, average_post_first_token_ms: null
    }],
    by_status: [
      { status: 502, requests: 2, error_requests: 2, total_tokens: 0, average_duration_ms: 800 },
      { status: 200, requests: 1, error_requests: 0, total_tokens: 0, average_duration_ms: 300 }
    ],
    by_credential: [
      { credential: "primary-a", requests: 2, error_requests: 1, total_tokens: 10, average_duration_ms: 1_500 },
      { credential: null, requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: null }
    ],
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

function usageSnapshot(byModel: LogStatsSnapshot["by_model"], byEndpoint: LogStatsSnapshot["by_endpoint"] = []): LogUsageStatsSnapshot {
  return {
    view: "usage",
    generated_at: "2026-08-07T03:00:00.000Z",
    range: { from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T03:00:00.000Z" },
    retained_range: { oldest_at: null, newest_at: null },
    trend: [],
    by_model: byModel,
    by_endpoint: byEndpoint,
    by_profile: [],
    summary: { ...metric({ requests: 4 }), average_rpm: 0, average_tpm: 0 },
    overview: null
  };
}

describe("dashboard secondary breakdowns", () => {
  it("opens logs filtered by endpoint or status code from the new panels", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panels = [...container.querySelectorAll(".analytics-secondary-breakdowns .analytics-panel")];
      expect(panels.map((panel) => panel.querySelector("h3")?.textContent)).toEqual(["端点分布", "状态码分布", "凭据分布"]);
      expect([...container.querySelectorAll(".analytics-panel h3")].map((heading) => heading.textContent)).not.toContain("Claude 场景");
      expect(panels[0].querySelector(".analytics-distribution-row > small")?.textContent).toBe("2 错误 · 0 Token · 平均 1.20s");
      expect([...panels[1].querySelectorAll(".analytics-distribution-row > small")].map((small) => small.textContent))
        .toEqual(["2 错误 · 0 Token · 平均 800ms", "0 错误 · 0 Token · 平均 300ms"]);
      expect([...panels[2].querySelectorAll(".analytics-distribution-row > small")].map((small) => small.textContent))
        .toEqual(["1 错误 · 10 Token · 平均 1.50s", "1 错误 · 0 Token"]);
      const endpointButton = panels[0].querySelector<HTMLButtonElement>(".analytics-drilldown")!;
      expect(endpointButton.getAttribute("aria-label")).toBe("查看 /responses 的请求日志");
      await act(async () => { endpointButton.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, endpoint: "/responses" });

      const statusButtons = [...panels[1].querySelectorAll<HTMLButtonElement>(".analytics-drilldown")];
      expect(statusButtons.map((button) => button.textContent)).toEqual(["502 ↗", "200 ↗"]);
      expect(panels[1].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      await act(async () => { statusButtons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, statusCode: 502 });

      const credentialButtons = [...panels[2].querySelectorAll<HTMLButtonElement>(".analytics-drilldown")];
      expect(credentialButtons.map((button) => button.textContent)).toEqual(["primary-a ↗", "未标注凭据 ↗"]);
      await act(async () => { credentialButtons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, keyName: "primary-a" });
      await act(async () => { credentialButtons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, keyName: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the duration histogram and opens the slowest request in the logs", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.summary.duration_p50_ms = 240;
    data.summary.duration_p95_ms = 1_200;
    data.summary.average_duration_ms = 320;
    data.duration_histogram = [
      { min_ms: 0, max_ms: 100, requests: 1, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 1, error_requests: 0 },
      { min_ms: 300, max_ms: 1_000, requests: 0, error_requests: 0 },
      { min_ms: 1_000, max_ms: 3_000, requests: 1, error_requests: 1 },
      { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
    ];
    data.slowest_requests = [
      {
        request_id: "req-slow-1", time: "2026-08-07T02:30:00.000Z", status: 502, route: "compact",
        endpoint: "/v1/responses/compact", response_model: null, duration_ms: 3_850, first_token_ms: null, is_error: true
      },
      {
        request_id: "req-slow-2", time: "2026-08-07T02:10:00.000Z", status: 200, route: "primary",
        endpoint: "/v1/responses", response_model: "gpt-5.2", duration_ms: 1_200, first_token_ms: 400, is_error: false
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLog = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={() => undefined}
          onOpenLog={onOpenLog}
        />
      ));
      const panels = [...container.querySelectorAll(".analytics-panel")];
      const histogram = panels.find((panel) => panel.querySelector("h3")?.textContent === "耗时分布")!;
      expect(histogram.querySelector(".analytics-hour-bars")?.getAttribute("aria-label"))
        .toBe("响应耗时分布：P50 240ms，P95 1.20s，峰值 < 100ms 1 请求，共 3 请求，1 错误");
      expect(histogram.textContent).toContain("P50 240ms · P95 1.20s · 平均 320ms");
      expect(histogram.textContent).toContain("≥ 30s");
      expect(histogram.querySelectorAll(".analytics-hour-error")).toHaveLength(1);

      const slowest = panels.find((panel) => panel.querySelector("h3")?.textContent === "最慢请求")!;
      const buttons = [...slowest.querySelectorAll<HTMLButtonElement>(".analytics-slowest-item")];
      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "在日志中打开请求 req-slow-1",
        "在日志中打开请求 req-slow-2"
      ]);
      expect(buttons[0].textContent).toContain("3.85s");
      expect(buttons[0].textContent).toContain("502");
      expect(buttons[0].textContent).toContain("压缩");
      expect(buttons[0].textContent).toContain("/v1/responses/compact");
      expect(buttons[0].textContent).toContain("未识别模型");
      expect(buttons[1].textContent).toContain("gpt-5.2");
      expect(buttons[1].textContent).toContain("首响应 400ms");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLog).toHaveBeenCalledWith("req-slow-1");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens logs filtered to a histogram bucket's duration range", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.duration_histogram = [
      { min_ms: 0, max_ms: 100, requests: 1, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 1, error_requests: 0 },
      { min_ms: 300, max_ms: 1_000, requests: 0, error_requests: 0 },
      { min_ms: 1_000, max_ms: 3_000, requests: 1, error_requests: 1 },
      { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 1, error_requests: 0 }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const histogram = [...container.querySelectorAll(".analytics-panel")]
        .find((panel) => panel.querySelector("h3")?.textContent === "耗时分布")!;
      const buttons = [...histogram.querySelectorAll<HTMLButtonElement>("button.analytics-hour-column")];
      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "在日志中查看 < 100ms 的请求",
        "在日志中查看 100–300ms 的请求",
        "在日志中查看 1–3s 的请求",
        "在日志中查看 ≥ 30s 的请求"
      ]);
      expect(histogram.querySelectorAll(".analytics-hour-column")).toHaveLength(7);
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, minDurationMs: 100, maxDurationMs: 300 });
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, maxDurationMs: 100 });
      await act(async () => { buttons[3].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, minDurationMs: 30_000 });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders outcome distribution buckets with error tones and opens logs by outcome", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_outcome = [
      { outcome: "success", requests: 1, error_requests: 0, total_tokens: 20, average_duration_ms: 400 },
      { outcome: "timeout", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 900 },
      { outcome: null, requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: null }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const grid = [...container.querySelectorAll(".analytics-chart-grid")]
        .find((element) => [...element.querySelectorAll("h3")].map((heading) => heading.textContent).join(",") === "结果分布,最慢请求");
      expect(grid).not.toBeUndefined();
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "结果分布")!;
      expect(panel.querySelector(".analytics-panel-meta")?.textContent).toBe("按结果分类 · 点击查看该结果日志");
      const rows = [...panel.querySelectorAll(".analytics-distribution-row")];
      expect(rows.map((row) => row.querySelector(".analytics-distribution-label button")?.textContent))
        .toEqual(["成功 ↗", "超时 ↗", "未记录结果 ↗"]);
      expect(rows.map((row) => row.querySelector(":scope > small")?.textContent))
        .toEqual(["0 错误 · 20 Token · 平均 400ms", "1 错误 · 0 Token · 平均 900ms", "1 错误 · 0 Token"]);
      expect(rows[0].querySelector(".analytics-distribution-track .is-error")).toBeNull();
      expect(rows[1].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      expect(rows[2].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      expect(buttons[1].getAttribute("aria-label")).toBe("查看 超时 的请求日志");
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, outcome: "timeout" });
      await act(async () => { buttons[2].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, outcome: null });
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, outcome: "success" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders semantic result category buckets and opens logs by category", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_result_category = [
      { category: "success", requests: 1, error_requests: 0, total_tokens: 20, average_duration_ms: 400 },
      { category: "rate_limit", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 900 },
      { category: null, requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: null }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "结果类别")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent).toBe("按请求结果类别 · 点击查看该类别日志");
      const rows = [...panel.querySelectorAll(".analytics-distribution-row")];
      expect(rows.map((row) => row.querySelector(".analytics-distribution-label button")?.textContent))
        .toEqual(["成功 ↗", "限流 ↗", "未记录类别 ↗"]);
      expect(rows[0].querySelector(".analytics-distribution-track .is-error")).toBeNull();
      expect(rows[1].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      expect(rows[2].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, resultCategory: "rate_limit" });
      await act(async () => { buttons[2].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, resultCategory: null });
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, resultCategory: "success" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders Claude scene distribution and opens logs filtered by scene", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_scene = [
      { scene: "default", requests: 3, error_requests: 0, total_tokens: 30, average_duration_ms: 450 },
      { scene: "background", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 800 }
    ];
    data.scene_trend = [
      { bucket_start: "2026-08-07T00:00:00.000Z", scene: "default", requests: 2, error_requests: 0 },
      { bucket_start: "2026-08-07T00:00:00.000Z", scene: "background", requests: 1, error_requests: 1 },
      { bucket_start: "2026-08-07T01:00:00.000Z", scene: "default", requests: 1, error_requests: 0 }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "Claude 场景")!;
      expect(panel).not.toBeUndefined();
      const sceneGrid = container.querySelector(".analytics-scene-grid")!;
      expect([...sceneGrid.querySelectorAll(".analytics-panel h3")].map((heading) => heading.textContent))
        .toEqual(["Claude 场景", "Claude 场景趋势"]);
      const trendPanel = [...sceneGrid.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "Claude 场景趋势")!;
      expect(trendPanel.querySelector(".analytics-panel-meta")?.textContent).toBe("按小时 · 请求数堆叠 · 点击柱段下钻");
      expect(trendPanel.querySelector("svg")?.getAttribute("aria-label"))
        .toBe("Claude 场景趋势（按小时）：共 4 请求，1 错误；默认对话 3、后台任务 1");
      expect([...trendPanel.querySelectorAll(".analytics-scene-legend-item")].map((item) => item.textContent))
        .toEqual(["默认对话3", "后台任务1"]);
      expect(trendPanel.querySelectorAll(".analytics-scene-segment").length).toBeGreaterThan(0);
      expect(panel.querySelector(".analytics-panel-meta")?.textContent).toBe("Claude 请求按场景分布 · 点击查看该场景日志");
      const rows = [...panel.querySelectorAll(".analytics-distribution-row")];
      expect(rows.map((row) => row.querySelector(".analytics-distribution-label button")?.textContent))
        .toEqual(["默认对话 ↗", "后台任务 ↗"]);
      expect(rows.map((row) => row.querySelector(".analytics-share-label")?.textContent)).toEqual(["75.0%", "25.0%"]);
      expect(rows.map((row) => row.querySelector(":scope > small")?.textContent))
        .toEqual(["0 错误 · 30 Token · 平均 450ms", "1 错误 · 0 Token · 平均 800ms"]);
      expect(rows[0].querySelector(".analytics-distribution-track .is-error")).toBeNull();
      expect(rows[1].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      expect(buttons[0].getAttribute("aria-label")).toBe("查看 默认对话 的请求日志");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, scene: "default" });
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, scene: "background" });

      expect(trendPanel.querySelector('button[aria-label="导出 Claude 场景趋势 CSV"]')).not.toBeNull();
      const legendButtons = [...trendPanel.querySelectorAll<HTMLButtonElement>(".analytics-scene-legend-item")];
      expect(legendButtons.map((button) => button.getAttribute("aria-label")))
        .toEqual(["查看 默认对话 趋势日志", "查看 后台任务 趋势日志"]);
      await act(async () => { legendButtons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, scene: "default" });

      const segment = trendPanel.querySelector<SVGElement>(".analytics-scene-segment.scene-default")!;
      expect(segment).not.toBeNull();
      await act(async () => { segment.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({
        from: "2026-08-07T00:00:00.000Z",
        to: "2026-08-07T01:00:00.000Z",
        scene: "default"
      });

      const periodButton = trendPanel.querySelector<HTMLButtonElement>(".analytics-scene-trend-open")!;
      expect(periodButton.getAttribute("aria-label")).toMatch(/^查看 .+ 的 Claude 请求日志$/);
      await act(async () => { periodButton.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({
        from: "2026-08-07T01:00:00.000Z",
        to: "2026-08-07T02:00:00.000Z",
        route: "claude"
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the error summary panel with error tones and opens logs by exact error summary", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_error = [
      { error_summary: "upstream failed", requests: 2, error_requests: 2, total_tokens: 12, average_duration_ms: 700 },
      { error_summary: "OpenAI stream ended with response.failed.", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: null }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "错误摘要")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent).toBe("错误请求 Top 12 · 占错误请求 · 点击按该错误摘要筛选日志");
      const rows = [...panel.querySelectorAll(".analytics-distribution-row")];
      expect(rows.map((row) => row.querySelector(".analytics-distribution-label button")?.textContent))
        .toEqual(["upstream failed ↗", "OpenAI stream ended with response.failed. ↗"]);
      expect(rows.map((row) => row.querySelector(":scope > small")?.textContent))
        .toEqual(["12 Token · 平均 700ms", "0 Token"]);
      expect(rows.every((row) => row.querySelector(".analytics-distribution-track .is-error") !== null)).toBe(true);
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      expect(buttons[0].getAttribute("aria-label")).toBe("查看 upstream failed 的请求日志");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, errorSummary: "upstream failed" });
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, errorSummary: "OpenAI stream ended with response.failed." });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the model latency table with duration and first-token P50 / P95 and opens logs by exact response model", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_model = [
      {
        model: "gpt-a", requests: 3, error_requests: 1, usage_observed_requests: 3,
        input_tokens: 100, output_tokens: 0, cache_read_tokens: 40, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 120,
        average_duration_ms: 400.4, average_first_token_ms: 150.4, average_post_first_token_ms: 250.6, average_generation_tps: null,
        duration_p50_ms: 300, duration_p95_ms: 900,
        first_token_p50_ms: 200, first_token_p95_ms: 600,
        post_first_token_p50_ms: 100, post_first_token_p95_ms: 400,
        duration_samples: 3, first_token_samples: 2, post_first_token_samples: 2
      },
      {
        model: null, requests: 1, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null,
        duration_p50_ms: null, duration_p95_ms: null,
        first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "模型耗时")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent).toBe("请求量 Top 12 · 平均 / P50 / P95（总耗时 / 首响应 / 首响应后）· 点击表头排序 · 点击模型查看日志");
      expect([...panel.querySelectorAll("thead th")].map((cell) => cell.textContent))
        .toEqual([
          "响应模型", "请求↓", "错误↕", "平均总耗时↕", "平均首响应↕", "平均首响应后↕",
          "总耗时 P50↕", "总耗时 P95↕", "首响应 P50↕", "首响应 P95↕", "首响应后 P50↕", "首响应后 P95↕"
        ]);
      const rows = [...panel.querySelectorAll("tbody tr")];
      expect(rows.map((row) => [...row.querySelectorAll("td")].slice(1).map((cell) => cell.textContent)))
        .toEqual([
          ["3", "1", "400ms", "150ms", "251ms", "300ms", "900ms", "200ms", "600ms", "100ms", "400ms"],
          ["1", "0", "-", "-", "-", "-", "-", "-", "-", "-", "-"]
        ]);
      expect(rows[0].querySelector("td.is-error")).not.toBeNull();
      expect(rows[1].querySelector("td.is-error")).toBeNull();
      // P50/P95 cells carry the valid sample count behind each latency column.
      expect([...rows[0].querySelectorAll("td")].slice(6).map((cell) => cell.getAttribute("title"))).toEqual([
        "总耗时样本 3", "总耗时样本 3", "首响应样本 2", "首响应样本 2", "首响应后样本 2", "首响应后样本 2"
      ]);
      expect([...rows[1].querySelectorAll("td")].slice(6).map((cell) => cell.getAttribute("title"))).toEqual([
        "总耗时样本 0", "总耗时样本 0", "首响应样本 0", "首响应样本 0", "首响应后样本 0", "首响应后样本 0"
      ]);
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      expect(buttons[0].textContent).toBe("gpt-a ↗");
      expect(buttons[1].textContent).toBe("未识别模型 ↗");
      expect(buttons[0].getAttribute("aria-label")).toBe("查看 gpt-a 的请求日志");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, model: "gpt-a" });
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, model: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sorts the model latency table by any column with nulls last and keeps aria-sort in sync", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_model = [
      {
        model: "alpha", requests: 5, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 100, average_first_token_ms: 50, average_post_first_token_ms: 100, average_generation_tps: null,
        duration_p50_ms: 100, duration_p95_ms: 900, first_token_p50_ms: 50, first_token_p95_ms: 100,
        post_first_token_p50_ms: 50, post_first_token_p95_ms: 100
      },
      {
        model: "beta", requests: 2, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 300, average_first_token_ms: 200, average_post_first_token_ms: 500, average_generation_tps: null,
        duration_p50_ms: 300, duration_p95_ms: 300, first_token_p50_ms: 200, first_token_p95_ms: 200,
        post_first_token_p50_ms: 500, post_first_token_p95_ms: 500
      },
      {
        model: "gamma", requests: 1, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null,
        duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      function Harness() {
        const [preferences, setPreferences] = useState<AnalyticsPreferences | null>(null);
        return (
          <AnalyticsDashboardPage
            preferences={preferences}
            onPreferencesChange={setPreferences}
            onNavigate={() => undefined}
            onOpenLogs={() => undefined}
          />
        );
      }
      await act(async () => root.render(<Harness />));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "模型耗时")!;
      const order = () => [...panel.querySelectorAll("tbody .analytics-drilldown")].map((button) => button.textContent);
      const header = (label: string) => [...panel.querySelectorAll("thead th")]
        .find((cell) => cell.textContent?.startsWith(label))!;
      const clickHeader = async (label: string) => {
        await act(async () => { header(label).querySelector<HTMLButtonElement>("button")!.click(); });
      };

      expect(order()).toEqual(["alpha ↗", "beta ↗", "gamma ↗"]);
      expect(header("请求").getAttribute("aria-sort")).toBe("descending");
      expect(header("总耗时 P95").getAttribute("aria-sort")).toBeNull();

      await clickHeader("总耗时 P95");
      expect(order()).toEqual(["alpha ↗", "beta ↗", "gamma ↗"]);
      expect(header("总耗时 P95").getAttribute("aria-sort")).toBe("descending");
      expect(header("请求").getAttribute("aria-sort")).toBeNull();
      expect(header("总耗时 P95").textContent).toBe("总耗时 P95↓");

      await clickHeader("总耗时 P95");
      expect(order()).toEqual(["beta ↗", "alpha ↗", "gamma ↗"]);
      expect(header("总耗时 P95").getAttribute("aria-sort")).toBe("ascending");
      expect(header("总耗时 P95").textContent).toBe("总耗时 P95↑");

      await clickHeader("平均首响应后");
      expect(order()).toEqual(["beta ↗", "alpha ↗", "gamma ↗"]);
      expect(header("平均首响应后").getAttribute("aria-sort")).toBe("descending");

      await clickHeader("平均首响应后");
      expect(order()).toEqual(["alpha ↗", "beta ↗", "gamma ↗"]);
      expect(header("平均首响应后").getAttribute("aria-sort")).toBe("ascending");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the endpoint latency table with averages, P50 / P95 and opens logs by exact endpoint", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_endpoint = [
      {
        endpoint: "/v1/responses", requests: 3, error_requests: 1, total_tokens: 0,
        average_duration_ms: 400.4, average_first_token_ms: 150.4, average_post_first_token_ms: 250.6,
        duration_p50_ms: 300, duration_p95_ms: 900,
        first_token_p50_ms: 200, first_token_p95_ms: 600,
        post_first_token_p50_ms: 100, post_first_token_p95_ms: 400,
        duration_samples: 3, first_token_samples: 2, post_first_token_samples: 2
      },
      {
        endpoint: "/v1/messages", requests: 1, error_requests: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null,
        duration_p50_ms: null, duration_p95_ms: null,
        first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "端点耗时")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent)
        .toBe("请求量 Top 8 · 平均 / P50 / P95（总耗时 / 首响应 / 首响应后）· 点击表头排序 · 点击端点查看日志");
      expect([...panel.querySelectorAll("thead th")].map((cell) => cell.textContent))
        .toEqual([
          "端点", "请求↓", "错误↕", "平均总耗时↕", "平均首响应↕", "平均首响应后↕",
          "总耗时 P50↕", "总耗时 P95↕", "首响应 P50↕", "首响应 P95↕", "首响应后 P50↕", "首响应后 P95↕"
        ]);
      const rows = [...panel.querySelectorAll("tbody tr")];
      expect(rows.map((row) => [...row.querySelectorAll("td")].slice(1).map((cell) => cell.textContent)))
        .toEqual([
          ["3", "1", "400ms", "150ms", "251ms", "300ms", "900ms", "200ms", "600ms", "100ms", "400ms"],
          ["1", "0", "-", "-", "-", "-", "-", "-", "-", "-", "-"]
        ]);
      expect(rows[0].querySelector("td.is-error")).not.toBeNull();
      expect(rows[1].querySelector("td.is-error")).toBeNull();
      expect([...rows[0].querySelectorAll("td")].slice(6).map((cell) => cell.getAttribute("title"))).toEqual([
        "总耗时样本 3", "总耗时样本 3", "首响应样本 2", "首响应样本 2", "首响应后样本 2", "首响应后样本 2"
      ]);
      expect([...rows[1].querySelectorAll("td")].slice(6).map((cell) => cell.getAttribute("title"))).toEqual([
        "总耗时样本 0", "总耗时样本 0", "首响应样本 0", "首响应样本 0", "首响应后样本 0", "首响应后样本 0"
      ]);
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      expect(buttons[0].textContent).toBe("/v1/responses ↗");
      expect(buttons[1].textContent).toBe("/v1/messages ↗");
      expect(buttons[0].getAttribute("aria-label")).toBe("查看 /v1/responses 的请求日志");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, endpoint: "/v1/responses" });
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, endpoint: "/v1/messages" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sorts the endpoint latency table by any column with nulls last and keeps aria-sort in sync", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_endpoint = [
      {
        endpoint: "/v1/responses", requests: 5, error_requests: 0, total_tokens: 0,
        average_duration_ms: 100, average_first_token_ms: 50, average_post_first_token_ms: 100,
        duration_p50_ms: 100, duration_p95_ms: 900, first_token_p50_ms: 50, first_token_p95_ms: 100,
        post_first_token_p50_ms: 50, post_first_token_p95_ms: 100
      },
      {
        endpoint: "/v1/messages", requests: 2, error_requests: 0, total_tokens: 0,
        average_duration_ms: 300, average_first_token_ms: 200, average_post_first_token_ms: 500,
        duration_p50_ms: 300, duration_p95_ms: 300, first_token_p50_ms: 200, first_token_p95_ms: 200,
        post_first_token_p50_ms: 500, post_first_token_p95_ms: 500
      },
      {
        endpoint: "/v1/models", requests: 1, error_requests: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null,
        duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      function Harness() {
        const [preferences, setPreferences] = useState<AnalyticsPreferences | null>(null);
        return (
          <AnalyticsDashboardPage
            preferences={preferences}
            onPreferencesChange={setPreferences}
            onNavigate={() => undefined}
            onOpenLogs={() => undefined}
          />
        );
      }
      await act(async () => root.render(<Harness />));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "端点耗时")!;
      const order = () => [...panel.querySelectorAll("tbody .analytics-drilldown")].map((button) => button.textContent);
      const header = (label: string) => [...panel.querySelectorAll("thead th")]
        .find((cell) => cell.querySelector("button")?.textContent?.startsWith(label))!;
      const clickHeader = async (label: string) => {
        await act(async () => { header(label).querySelector<HTMLButtonElement>("button")!.click(); });
      };

      expect(order()).toEqual(["/v1/responses ↗", "/v1/messages ↗", "/v1/models ↗"]);
      expect(header("请求").getAttribute("aria-sort")).toBe("descending");
      expect(header("总耗时 P95").getAttribute("aria-sort")).toBeNull();

      await clickHeader("总耗时 P95");
      expect(order()).toEqual(["/v1/responses ↗", "/v1/messages ↗", "/v1/models ↗"]);
      expect(header("总耗时 P95").getAttribute("aria-sort")).toBe("descending");
      expect(header("请求").getAttribute("aria-sort")).toBeNull();
      expect(header("总耗时 P95").textContent).toBe("总耗时 P95↓");

      await clickHeader("总耗时 P95");
      expect(order()).toEqual(["/v1/messages ↗", "/v1/responses ↗", "/v1/models ↗"]);
      expect(header("总耗时 P95").getAttribute("aria-sort")).toBe("ascending");
      expect(header("总耗时 P95").textContent).toBe("总耗时 P95↑");

      await clickHeader("平均首响应后");
      expect(order()).toEqual(["/v1/messages ↗", "/v1/responses ↗", "/v1/models ↗"]);
      expect(header("平均首响应后").getAttribute("aria-sort")).toBe("descending");

      await clickHeader("平均首响应后");
      expect(order()).toEqual(["/v1/responses ↗", "/v1/messages ↗", "/v1/models ↗"]);
      expect(header("平均首响应后").getAttribute("aria-sort")).toBe("ascending");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows average duration on the model path table", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.model_mappings = [{
      host: "api.example.test", source_model: "gpt-a", target_model: null, response_model: "gpt-a",
      ...metric({ requests: 2, error_requests: 0, input_tokens: 10, cache_read_tokens: 5, total_tokens: 40, average_duration_ms: 1_200 })
    }];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={() => undefined}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "模型路径")!;
      expect([...panel.querySelectorAll("thead th")].map((cell) => cell.textContent))
        .toEqual(["Host", "请求模型", "上游模型", "响应模型", "请求↓", "错误↕", "缓存命中率↕", "总 Token↕", "平均耗时↕"]);
      const cells = [...panel.querySelectorAll("tbody td")].map((cell) => cell.textContent);
      expect(cells.slice(4)).toEqual(["2", "0", "50.0%", "40", "1.20s"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sorts the model path table by any numeric column with nulls last", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.model_mappings = [
      {
        host: "a.example", source_model: "s-a", target_model: "t-a", response_model: "m-a",
        ...metric({ requests: 4, error_requests: 0, input_tokens: 100, cache_read_tokens: 50, total_tokens: 80, average_duration_ms: 1_000 })
      },
      {
        host: "b.example", source_model: "s-b", target_model: "t-b", response_model: "m-b",
        ...metric({ requests: 2, error_requests: 1, input_tokens: 100, cache_read_tokens: 10, total_tokens: 200, average_duration_ms: null })
      },
      {
        host: "c.example", source_model: null, target_model: null, response_model: null,
        ...metric({ requests: 1, error_requests: 0, input_tokens: 0, cache_read_tokens: 0, total_tokens: 5, average_duration_ms: 3_000 })
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      function Harness() {
        const [preferences, setPreferences] = useState<AnalyticsPreferences | null>(null);
        return (
          <AnalyticsDashboardPage
            preferences={preferences}
            onPreferencesChange={setPreferences}
            onNavigate={() => undefined}
            onOpenLogs={() => undefined}
          />
        );
      }
      await act(async () => root.render(<Harness />));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "模型路径")!;
      const order = () => [...panel.querySelectorAll("tbody .analytics-drilldown")].map((button) => button.textContent);
      const header = (label: string) => [...panel.querySelectorAll("thead th")]
        .find((cell) => cell.querySelector("button")?.textContent?.startsWith(label))!;
      const clickHeader = async (label: string) => {
        await act(async () => { header(label).querySelector<HTMLButtonElement>("button")!.click(); });
      };

      expect(order()).toEqual(["m-a ↗", "m-b ↗", "未识别模型 ↗"]);
      expect(header("请求").getAttribute("aria-sort")).toBe("descending");
      expect(header("平均耗时").getAttribute("aria-sort")).toBeNull();

      await clickHeader("平均耗时");
      expect(order()).toEqual(["未识别模型 ↗", "m-a ↗", "m-b ↗"]);
      expect(header("平均耗时").getAttribute("aria-sort")).toBe("descending");
      expect(header("请求").getAttribute("aria-sort")).toBeNull();

      await clickHeader("平均耗时");
      expect(order()).toEqual(["m-a ↗", "未识别模型 ↗", "m-b ↗"]);
      expect(header("平均耗时").getAttribute("aria-sort")).toBe("ascending");

      await clickHeader("缓存命中率");
      expect(order()).toEqual(["m-a ↗", "m-b ↗", "未识别模型 ↗"]);
      expect(header("缓存命中率").getAttribute("aria-sort")).toBe("descending");
      await clickHeader("缓存命中率");
      expect(order()).toEqual(["m-b ↗", "m-a ↗", "未识别模型 ↗"]);
      expect(header("缓存命中率").getAttribute("aria-sort")).toBe("ascending");

      await clickHeader("错误");
      expect(order()).toEqual(["m-b ↗", "m-a ↗", "未识别模型 ↗"]);
      await clickHeader("总 Token");
      expect(order()).toEqual(["m-b ↗", "m-a ↗", "未识别模型 ↗"]);
      await clickHeader("请求");
      expect(order()).toEqual(["m-a ↗", "m-b ↗", "未识别模型 ↗"]);
      expect(header("请求").getAttribute("aria-sort")).toBe("descending");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("exports the displayed model, endpoint tables and hour profile as CSV", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_endpoint = [
      {
        endpoint: "/v1/responses", requests: 3, error_requests: 0, total_tokens: 0,
        average_duration_ms: 100, average_first_token_ms: 50, average_post_first_token_ms: 100,
        duration_p50_ms: 100, duration_p95_ms: 900, first_token_p50_ms: 50, first_token_p95_ms: 100,
        post_first_token_p50_ms: 50, post_first_token_p95_ms: 100,
        duration_samples: 3, first_token_samples: 3, post_first_token_samples: 3
      },
      {
        endpoint: "/v1/messages", requests: 1, error_requests: 0, total_tokens: 0,
        average_duration_ms: 300, average_first_token_ms: 200, average_post_first_token_ms: 500,
        duration_p50_ms: 300, duration_p95_ms: 300, first_token_p50_ms: 200, first_token_p95_ms: 200,
        post_first_token_p50_ms: 500, post_first_token_p95_ms: 500,
        duration_samples: 1, first_token_samples: 1, post_first_token_samples: 1
      }
    ];
    data.by_model = [
      {
        model: "alpha", requests: 3, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 100, average_first_token_ms: 50, average_post_first_token_ms: 100, average_generation_tps: null,
        duration_p50_ms: 100, duration_p95_ms: 900, first_token_p50_ms: 50, first_token_p95_ms: 100,
        post_first_token_p50_ms: 50, post_first_token_p95_ms: 100,
        duration_samples: 3, first_token_samples: 3, post_first_token_samples: 3
      },
      {
        model: "beta", requests: 2, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 300, average_first_token_ms: 200, average_post_first_token_ms: 500, average_generation_tps: null,
        duration_p50_ms: 300, duration_p95_ms: 300, first_token_p50_ms: 200, first_token_p95_ms: 200,
        post_first_token_p50_ms: 500, post_first_token_p95_ms: 500,
        duration_samples: 2, first_token_samples: 2, post_first_token_samples: 2
      }
    ];
    data.model_mappings = [{
      host: "api.example.test", source_model: "gpt-a", target_model: null, response_model: "gpt-a",
      ...metric({ requests: 2, error_requests: 0, input_tokens: 10, cache_read_tokens: 5, total_tokens: 40, average_duration_ms: 1_200 })
    }];
    const latencyDownload = vi.spyOn(analyticsCsv, "downloadModelLatencyCsv").mockImplementation(() => undefined);
    const pathDownload = vi.spyOn(analyticsCsv, "downloadModelPathCsv").mockImplementation(() => undefined);
    const endpointDownload = vi.spyOn(analyticsCsv, "downloadEndpointLatencyCsv").mockImplementation(() => undefined);
    const hourDownload = vi.spyOn(analyticsCsv, "downloadHourProfileCsv").mockImplementation(() => undefined);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={() => undefined}
        />
      ));
      const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      expect(button("导出模型耗时 CSV").textContent).toBe("导出 CSV");
      expect(button("导出模型路径 CSV").textContent).toBe("导出 CSV");
      expect(button("导出端点耗时 CSV").textContent).toBe("导出 CSV");
      expect(button("导出时段分布 CSV").textContent).toBe("导出 CSV");

      await act(async () => { button("导出模型耗时 CSV").click(); });
      expect(latencyDownload).toHaveBeenCalledTimes(1);
      expect(latencyDownload.mock.calls[0][0].map((row) => row.model)).toEqual(["alpha", "beta"]);

      await act(async () => { button("导出模型路径 CSV").click(); });
      expect(pathDownload).toHaveBeenCalledTimes(1);
      expect(pathDownload.mock.calls[0][0].map((row) => row.response_model)).toEqual(["gpt-a"]);

      await act(async () => { button("导出端点耗时 CSV").click(); });
      expect(endpointDownload).toHaveBeenCalledTimes(1);
      expect(endpointDownload.mock.calls[0][0].map((row) => row.endpoint)).toEqual(["/v1/responses", "/v1/messages"]);

      await act(async () => { button("导出时段分布 CSV").click(); });
      expect(hourDownload).toHaveBeenCalledTimes(1);
      expect(hourDownload.mock.calls[0][0]).toHaveLength(24);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("exports distribution panels, profile distribution and search recovery as CSV", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_route = [
      { ...metric({ requests: 2, error_requests: 1, total_tokens: 20, average_duration_ms: 100 }), route: "primary" },
      { ...metric({ requests: 1, error_requests: 0, total_tokens: 10, average_duration_ms: 300 }), route: "claude" }
    ];
    data.by_host = [{ ...metric({ requests: 3, error_requests: 1, total_tokens: 30, average_duration_ms: 200 }), host: "api.example.test" }];
    data.by_model = [{
      model: "alpha", requests: 2, error_requests: 1, usage_observed_requests: 0,
      input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 10,
      average_duration_ms: 120, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null
    }];
    data.by_profile = [{
      profile_id: "codex-a", profile_name: "Codex A", requests: 2, error_requests: 1, usage_observed_requests: 2,
      input_tokens: 5, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
      total_tokens: 10, average_duration_ms: 150, average_generation_tps: null
    }];
    data.by_scene = [{ scene: "default", requests: 1, error_requests: 0, total_tokens: 5, average_duration_ms: 90 }];
    data.by_outcome = [{ outcome: "success", requests: 2, error_requests: 0, total_tokens: 10, average_duration_ms: 100 }];
    data.by_result_category = [{ category: "rate_limit", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 800 }];
    data.by_error = [{ error_summary: "upstream timeout", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 800 }];
    data.search_recovery = {
      requests: 2, success_requests: 1, failed_requests: 1, running_requests: 0, searches: 3,
      reasons: [{ reason: "native_error", requests: 2, failed_requests: 1, searches: 3 }],
      providers: [{ provider: "mysearch", requests: 2 }]
    };
    const distributionDownload = vi.spyOn(analyticsCsv, "downloadDistributionCsv").mockImplementation(() => undefined);
    const profileDownload = vi.spyOn(analyticsCsv, "downloadProfileDistributionCsv").mockImplementation(() => undefined);
    const recoveryDownload = vi.spyOn(analyticsCsv, "downloadSearchRecoveryCsv").mockImplementation(() => undefined);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      function Harness() {
        const [preferences, setPreferences] = useState<AnalyticsPreferences | null>(null);
        return (
          <AnalyticsDashboardPage
            preferences={preferences}
            onPreferencesChange={setPreferences}
            onNavigate={() => undefined}
            onOpenLogs={() => undefined}
          />
        );
      }
      await act(async () => root.render(<Harness />));
      const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      const labels = [
        "导出来源分布 CSV", "导出模型分布 CSV", "导出端点分布 CSV", "导出状态码分布 CSV",
        "导出凭据分布 CSV", "导出档案分布 CSV", "导出 Claude 场景分布 CSV",
        "导出结果分布 CSV", "导出结果类别 CSV", "导出错误摘要 CSV", "导出搜索回退 CSV"
      ];
      for (const label of labels) {
        expect(button(label).textContent).toBe("导出 CSV");
      }

      await act(async () => { button("导出来源分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "source-distribution", "platform",
        [
          { key: "GPT", requests: 2, error_requests: 1, total_tokens: 20, average_duration_ms: 100 },
          { key: "Claude", requests: 1, error_requests: 0, total_tokens: 10, average_duration_ms: 300 }
        ]
      );
      const hostTab = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="来源维度"] button')]
        .find((element) => element.textContent === "Host")!;
      await act(async () => hostTab.click());
      await act(async () => { button("导出来源分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "source-distribution", "host",
        [{ key: "api.example.test", requests: 3, error_requests: 1, total_tokens: 30, average_duration_ms: 200 }]
      );

      await act(async () => { button("导出模型分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "model-distribution", "model",
        [{ key: "alpha", requests: 2, error_requests: 1, total_tokens: 10, average_duration_ms: 120 }]
      );
      await act(async () => { button("导出端点分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "endpoint-distribution", "endpoint",
        [{ key: "/responses", requests: 3, error_requests: 2, total_tokens: 0, average_duration_ms: 1200 }]
      );
      await act(async () => { button("导出状态码分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "status-distribution", "status",
        [
          { key: 502, requests: 2, error_requests: 2, total_tokens: 0, average_duration_ms: 800 },
          { key: 200, requests: 1, error_requests: 0, total_tokens: 0, average_duration_ms: 300 }
        ]
      );
      await act(async () => { button("导出凭据分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "credential-distribution", "credential",
        [
          { key: "primary-a", requests: 2, error_requests: 1, total_tokens: 10, average_duration_ms: 1500 },
          { key: "", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: null }
        ]
      );
      await act(async () => { button("导出 Claude 场景分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "scene-distribution", "scene",
        [{ key: "default", requests: 1, error_requests: 0, total_tokens: 5, average_duration_ms: 90 }]
      );
      await act(async () => { button("导出结果分布 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "outcome-distribution", "stream_outcome",
        [{ key: "success", requests: 2, error_requests: 0, total_tokens: 10, average_duration_ms: 100 }]
      );
      await act(async () => { button("导出结果类别 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "result-category-distribution", "result_category",
        [{ key: "rate_limit", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 800 }]
      );
      await act(async () => { button("导出错误摘要 CSV").click(); });
      expect(distributionDownload).toHaveBeenLastCalledWith(
        "error-summary", "error_summary",
        [{ key: "upstream timeout", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 800 }]
      );

      await act(async () => { button("导出档案分布 CSV").click(); });
      expect(profileDownload).toHaveBeenCalledTimes(1);
      expect(profileDownload.mock.calls[0][0]).toEqual(data.by_profile);

      await act(async () => { button("导出搜索回退 CSV").click(); });
      expect(recoveryDownload).toHaveBeenCalledTimes(1);
      expect(recoveryDownload.mock.calls[0][0]).toEqual(data.search_recovery);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the first-token histogram and slowest first-token requests with drilldowns", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.summary.first_token_p50_ms = 180;
    data.summary.first_token_p95_ms = 2_400;
    data.summary.average_first_token_ms = 420;
    data.first_token_histogram = [
      { min_ms: 0, max_ms: 100, requests: 0, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 2, error_requests: 0 },
      { min_ms: 300, max_ms: 1_000, requests: 0, error_requests: 0 },
      { min_ms: 1_000, max_ms: 3_000, requests: 1, error_requests: 1 },
      { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
    ];
    data.slowest_first_token_requests = [
      {
        request_id: "req-ttft-1", time: "2026-08-07T02:40:00.000Z", status: 200, route: "primary",
        endpoint: "/v1/responses", response_model: "gpt-5.2", duration_ms: 2_400, first_token_ms: 1_800, is_error: false
      },
      {
        request_id: "req-ttft-2", time: "2026-08-07T02:20:00.000Z", status: 502, route: "claude",
        endpoint: "/v1/messages", response_model: null, duration_ms: 900, first_token_ms: 700, is_error: true
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const onOpenLog = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
          onOpenLog={onOpenLog}
        />
      ));
      const panels = [...container.querySelectorAll(".analytics-panel")];
      const histogram = panels.find((panel) => panel.querySelector("h3")?.textContent === "首响应分布")!;
      expect(histogram).not.toBeUndefined();
      expect(histogram.querySelector(".analytics-panel-meta")?.textContent).toBe("按首响应耗时 · 点击柱体查看该区间日志");
      expect(histogram.querySelector(".analytics-hour-bars")?.getAttribute("aria-label"))
        .toBe("首响应分布：P50 180ms，P95 2.40s，峰值 100–300ms 2 请求，共 3 请求，1 错误");
      expect(histogram.textContent).toContain("P50 180ms · P95 2.40s · 平均 420ms");
      expect(histogram.querySelectorAll(".analytics-hour-error")).toHaveLength(1);
      const bucketButtons = [...histogram.querySelectorAll<HTMLButtonElement>("button.analytics-hour-column")];
      expect(bucketButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "在日志中查看首响应 100–300ms 的请求",
        "在日志中查看首响应 1–3s 的请求"
      ]);
      await act(async () => { bucketButtons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, minFirstTokenMs: 1_000, maxFirstTokenMs: 3_000 });

      const slowest = panels.find((panel) => panel.querySelector("h3")?.textContent === "最慢首响应")!;
      expect(slowest.querySelector(".analytics-panel-meta")?.textContent).toBe("首响应耗时 Top 5 · 点击在日志中打开");
      const buttons = [...slowest.querySelectorAll<HTMLButtonElement>(".analytics-slowest-item")];
      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "在日志中打开请求 req-ttft-1",
        "在日志中打开请求 req-ttft-2"
      ]);
      expect(buttons[0].textContent).toContain("1.80s");
      expect(buttons[0].textContent).toContain("总耗时 2.40s");
      expect(buttons[0].textContent).toContain("gpt-5.2");
      expect(buttons[1].textContent).toContain("700ms");
      expect(buttons[1].textContent).toContain("总耗时 900ms");
      expect(buttons[1].textContent).toContain("未识别模型");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLog).toHaveBeenCalledWith("req-ttft-1");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the post-first-token histogram and slowest post-first-token requests with drilldowns", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.summary.post_first_token_p50_ms = 240;
    data.summary.post_first_token_p95_ms = 3_100;
    data.summary.average_post_first_token_ms = 610;
    data.post_first_token_histogram = [
      { min_ms: 0, max_ms: 100, requests: 0, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 1, error_requests: 0 },
      { min_ms: 300, max_ms: 1_000, requests: 2, error_requests: 1 },
      { min_ms: 1_000, max_ms: 3_000, requests: 1, error_requests: 0 },
      { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
    ];
    data.slowest_post_first_token_requests = [
      {
        request_id: "req-post-1", time: "2026-08-07T02:40:00.000Z", status: 200, route: "primary",
        endpoint: "/v1/responses", response_model: "gpt-5.2", duration_ms: 4_000, first_token_ms: 500, is_error: false
      },
      {
        request_id: "req-post-2", time: "2026-08-07T02:20:00.000Z", status: 502, route: "claude",
        endpoint: "/v1/messages", response_model: null, duration_ms: 1_300, first_token_ms: 300, is_error: true
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const onOpenLog = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
          onOpenLog={onOpenLog}
        />
      ));
      const panels = [...container.querySelectorAll(".analytics-panel")];
      const titles = panels.map((panel) => panel.querySelector("h3")?.textContent);
      expect(titles.indexOf("首响应后耗时分布")).toBeGreaterThan(titles.indexOf("最慢首响应"));
      expect(titles.indexOf("最慢首响应后耗时")).toBe(titles.indexOf("首响应后耗时分布") + 1);
      const histogram = panels.find((panel) => panel.querySelector("h3")?.textContent === "首响应后耗时分布")!;
      expect(histogram.querySelector(".analytics-panel-meta")?.textContent).toBe("总耗时 − 首响应 · 点击柱体查看该区间日志");
      expect(histogram.querySelector(".analytics-hour-bars")?.getAttribute("aria-label"))
        .toBe("首响应后耗时分布：P50 240ms，P95 3.10s，峰值 300ms–1s 2 请求，共 4 请求，1 错误");
      expect(histogram.textContent).toContain("P50 240ms · P95 3.10s · 平均 610ms");
      expect(histogram.textContent).toContain("4 条含首响应后耗时样本");
      expect(histogram.querySelectorAll(".analytics-hour-error")).toHaveLength(1);
      const bucketButtons = [...histogram.querySelectorAll<HTMLButtonElement>("button.analytics-hour-column")];
      expect(bucketButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "在日志中查看首响应后耗时 100–300ms 的请求",
        "在日志中查看首响应后耗时 300ms–1s 的请求",
        "在日志中查看首响应后耗时 1–3s 的请求"
      ]);
      await act(async () => { bucketButtons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, minPostFirstTokenMs: 300, maxPostFirstTokenMs: 1_000 });

      const slowest = panels.find((panel) => panel.querySelector("h3")?.textContent === "最慢首响应后耗时")!;
      expect(slowest.querySelector(".analytics-panel-meta")?.textContent).toBe("首响应后耗时 Top 5 · 点击在日志中打开");
      const buttons = [...slowest.querySelectorAll<HTMLButtonElement>(".analytics-slowest-item")];
      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "在日志中打开请求 req-post-1",
        "在日志中打开请求 req-post-2"
      ]);
      expect(buttons[0].textContent).toContain("3.50s");
      expect(buttons[0].textContent).toContain("总耗时 4.00s · 首响应 500ms");
      expect(buttons[0].textContent).toContain("gpt-5.2");
      expect(buttons[1].textContent).toContain("1.00s");
      expect(buttons[1].textContent).toContain("总耗时 1.30s · 首响应 300ms");
      expect(buttons[1].textContent).toContain("未识别模型");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLog).toHaveBeenCalledWith("req-post-1");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("usage model table", () => {
  it("renders the usage model table with token composition and opens logs by exact model", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = usageSnapshot([
      {
        model: "gpt-a", requests: 3, error_requests: 1, usage_observed_requests: 3,
        input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, cache_creation_tokens: 5,
        reasoning_tokens: 3, total_tokens: 125,
        average_duration_ms: 400.4, average_first_token_ms: 150, average_post_first_token_ms: 250, average_generation_tps: 42.5
      },
      {
        model: null, requests: 1, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
        reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null
      }
    ]);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <UsageAnalyticsPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "模型用量")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent)
        .toBe("请求量 Top 12 · Token 构成 / 缓存命中率 / 平均耗时 / 生成速度 · 点击表头排序 · 点击模型查看日志");
      expect([...panel.querySelectorAll("thead th")].map((cell) => cell.textContent))
        .toEqual([
          "响应模型", "请求↓", "错误↕", "输入↕", "输出↕", "缓存读取↕", "缓存创建↕",
          "缓存命中率↕", "总 Token↕", "平均耗时↕", "生成速度↕"
        ]);
      const rows = [...panel.querySelectorAll("tbody tr")];
      expect(rows.map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent)))
        .toEqual([
          ["gpt-a ↗", "3", "1", "100", "20", "40", "5", "40.0%", "125", "400ms", "42.5 tok/s"],
          ["未识别模型 ↗", "1", "0", "0", "0", "0", "0", "-", "0", "-", "-"]
        ]);
      expect(rows[0].querySelector("td.is-error")).not.toBeNull();
      expect(rows[1].querySelector("td.is-error")).toBeNull();
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      expect(buttons[0].getAttribute("aria-label")).toBe("查看 gpt-a 的请求日志");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, model: "gpt-a" });
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, model: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sorts the usage model table by any column with nulls last and keeps aria-sort in sync", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = usageSnapshot([
      {
        model: "alpha", requests: 5, error_requests: 0, usage_observed_requests: 5,
        input_tokens: 100, output_tokens: 10, cache_read_tokens: 50, cache_creation_tokens: 5,
        reasoning_tokens: 1, total_tokens: 200,
        average_duration_ms: 100, average_first_token_ms: 50, average_post_first_token_ms: 50, average_generation_tps: 80.5
      },
      {
        model: "beta", requests: 2, error_requests: 1, usage_observed_requests: 2,
        input_tokens: 100, output_tokens: 30, cache_read_tokens: 10, cache_creation_tokens: 0,
        reasoning_tokens: 0, total_tokens: 300,
        average_duration_ms: 300, average_first_token_ms: 100, average_post_first_token_ms: 200, average_generation_tps: 20.5
      },
      {
        model: "gamma", requests: 1, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
        reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null
      }
    ]);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      function Harness() {
        const [preferences, setPreferences] = useState<UsagePreferences | null>(null);
        return (
          <UsageAnalyticsPage
            preferences={preferences}
            onPreferencesChange={setPreferences}
            onNavigate={() => undefined}
            onOpenLogs={() => undefined}
          />
        );
      }
      await act(async () => root.render(<Harness />));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "模型用量")!;
      const order = () => [...panel.querySelectorAll("tbody .analytics-drilldown")].map((button) => button.textContent);
      const header = (label: string) => [...panel.querySelectorAll("thead th")]
        .find((cell) => cell.querySelector("button")?.textContent?.startsWith(label))!;
      const clickHeader = async (label: string) => {
        await act(async () => { header(label).querySelector<HTMLButtonElement>("button")!.click(); });
      };

      expect(order()).toEqual(["alpha ↗", "beta ↗", "gamma ↗"]);
      expect(header("请求").getAttribute("aria-sort")).toBe("descending");
      expect(header("输出").getAttribute("aria-sort")).toBeNull();

      await clickHeader("输出");
      expect(order()).toEqual(["beta ↗", "alpha ↗", "gamma ↗"]);
      expect(header("输出").getAttribute("aria-sort")).toBe("descending");
      expect(header("请求").getAttribute("aria-sort")).toBeNull();
      await clickHeader("输出");
      expect(order()).toEqual(["gamma ↗", "alpha ↗", "beta ↗"]);
      expect(header("输出").getAttribute("aria-sort")).toBe("ascending");

      await clickHeader("缓存命中率");
      expect(order()).toEqual(["alpha ↗", "beta ↗", "gamma ↗"]);
      expect(header("缓存命中率").getAttribute("aria-sort")).toBe("descending");
      await clickHeader("缓存命中率");
      expect(order()).toEqual(["beta ↗", "alpha ↗", "gamma ↗"]);
      expect(header("缓存命中率").getAttribute("aria-sort")).toBe("ascending");

      await clickHeader("平均耗时");
      expect(order()).toEqual(["beta ↗", "alpha ↗", "gamma ↗"]);
      await clickHeader("平均耗时");
      expect(order()).toEqual(["alpha ↗", "beta ↗", "gamma ↗"]);
      await clickHeader("总 Token");
      expect(order()).toEqual(["beta ↗", "alpha ↗", "gamma ↗"]);
      await clickHeader("生成速度");
      expect(order()).toEqual(["alpha ↗", "beta ↗", "gamma ↗"]);
      expect(header("生成速度").getAttribute("aria-sort")).toBe("descending");
      await clickHeader("生成速度");
      expect(order()).toEqual(["beta ↗", "alpha ↗", "gamma ↗"]);
      expect(header("生成速度").getAttribute("aria-sort")).toBe("ascending");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("exports the displayed usage model table as CSV", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = usageSnapshot([
      {
        model: "alpha", requests: 5, error_requests: 0, usage_observed_requests: 5,
        input_tokens: 100, output_tokens: 10, cache_read_tokens: 50, cache_creation_tokens: 5,
        reasoning_tokens: 1, total_tokens: 200,
        average_duration_ms: 100, average_first_token_ms: 50, average_post_first_token_ms: 50, average_generation_tps: null
      },
      {
        model: "beta", requests: 2, error_requests: 1, usage_observed_requests: 2,
        input_tokens: 100, output_tokens: 30, cache_read_tokens: 10, cache_creation_tokens: 0,
        reasoning_tokens: 0, total_tokens: 300,
        average_duration_ms: 300, average_first_token_ms: 100, average_post_first_token_ms: 200, average_generation_tps: null
      }
    ]);
    const download = vi.spyOn(analyticsCsv, "downloadUsageModelCsv").mockImplementation(() => undefined);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <UsageAnalyticsPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={() => undefined}
        />
      ));
      const button = container.querySelector<HTMLButtonElement>('button[aria-label="导出模型用量 CSV"]')!;
      expect(button.textContent).toBe("导出 CSV");
      await act(async () => { button.click(); });
      expect(download).toHaveBeenCalledTimes(1);
      expect(download.mock.calls[0][0].map((row) => row.model)).toEqual(["alpha", "beta"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens logs filtered to a generation speed histogram bucket's range", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.generation_tps_histogram = [
      { min_tps: 0, max_tps: 10, requests: 1, error_requests: 0 },
      { min_tps: 10, max_tps: 30, requests: 0, error_requests: 0 },
      { min_tps: 30, max_tps: 60, requests: 0, error_requests: 0 },
      { min_tps: 60, max_tps: 120, requests: 2, error_requests: 1 },
      { min_tps: 120, max_tps: 240, requests: 0, error_requests: 0 },
      { min_tps: 240, max_tps: null, requests: 1, error_requests: 0 }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const histogram = [...container.querySelectorAll(".analytics-panel")]
        .find((panel) => panel.querySelector("h3")?.textContent === "生成速度分布")!;
      const buttons = [...histogram.querySelectorAll<HTMLButtonElement>("button.analytics-hour-column")];
      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        "在日志中查看生成速度 < 10 tok/s 的请求",
        "在日志中查看生成速度 60–120 tok/s 的请求",
        "在日志中查看生成速度 ≥ 240 tok/s 的请求"
      ]);
      expect(histogram.querySelectorAll(".analytics-hour-column")).toHaveLength(6);
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, maxGenerationTps: 10 });
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, minGenerationTps: 60, maxGenerationTps: 120 });
      await act(async () => { buttons[2].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, minGenerationTps: 240 });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows endpoint average duration and drills into logs from the usage endpoint distribution", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = usageSnapshot([], [
      {
        endpoint: "/v1/responses", requests: 3, error_requests: 1, total_tokens: 20,
        average_duration_ms: 1_200, average_first_token_ms: null, average_post_first_token_ms: null
      },
      {
        endpoint: "/v1/messages", requests: 1, error_requests: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null
      }
    ]);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <UsageAnalyticsPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "端点分布")!;
      expect(panel).not.toBeUndefined();
      expect([...panel.querySelectorAll(".analytics-distribution-row > small")].map((small) => small.textContent))
        .toEqual(["1 错误 · 20 Token · 平均 1.20s", "0 错误 · 0 Token"]);
      const button = panel.querySelector<HTMLButtonElement>(".analytics-drilldown")!;
      expect(button.getAttribute("aria-label")).toBe("查看 /v1/responses 的请求日志");
      await act(async () => { button.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, endpoint: "/v1/responses" });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("model generation speed and slowest generation panels", () => {
  it("ranks models by generation speed and opens logs by model or request", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_model = [
      {
        model: "gpt-a", requests: 4, error_requests: 1, usage_observed_requests: 4,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 1_000, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: 100,
        generation_p50_tps: 80, generation_p95_tps: 250, generation_samples: 3
      },
      {
        model: "claude-b", requests: 3, error_requests: 0, usage_observed_requests: 3,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 800, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: 250,
        generation_p50_tps: 200, generation_p95_tps: 300, generation_samples: 2
      },
      {
        model: null, requests: 1, error_requests: 0, usage_observed_requests: 1,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 300, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null,
        generation_p50_tps: null, generation_p95_tps: null, generation_samples: 0
      }
    ];
    data.slowest_generation_requests = [
      {
        request_id: "g-3", time: "2026-08-07T00:02:00.000Z", status: 200, route: "primary",
        endpoint: "/v1/responses", response_model: "gpt-a", duration_ms: 1_000, first_token_ms: null, is_error: false, generation_tps: 100
      },
      {
        request_id: "g-2", time: "2026-08-07T00:01:00.000Z", status: 200, route: "claude",
        endpoint: "/v1/messages", response_model: "claude-b", duration_ms: 500, first_token_ms: 100, is_error: false, generation_tps: 200
      }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const onOpenLog = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
          onOpenLog={onOpenLog}
        />
      ));
      const panels = [...container.querySelectorAll(".analytics-panel")];
      const titles = panels.map((panel) => panel.querySelector("h3")?.textContent);
      expect(titles.indexOf("模型生成速度")).toBe(titles.indexOf("生成速度分布") + 1);
      expect(titles.indexOf("最慢生成")).toBe(titles.indexOf("模型生成速度") + 1);
      expect(titles.indexOf("结果分布")).toBe(titles.indexOf("最慢生成") + 1);

      const speed = panels.find((panel) => panel.querySelector("h3")?.textContent === "模型生成速度")!;
      expect(speed.querySelector(".analytics-panel-meta")?.textContent).toBe("请求量 Top 12 · 平均 / P50 / P95（tok/s）· 点击模型查看日志");
      const rows = [...speed.querySelectorAll(".analytics-distribution-row")];
      expect(rows.map((row) => row.querySelector(".analytics-drilldown")?.textContent)).toEqual(["claude-b ↗", "gpt-a ↗"]);
      expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["250.0 tok/s", "100.0 tok/s"]);
      expect(rows.map((row) => row.querySelector("small")?.textContent)).toEqual([
        "P50 200.0 tok/s · P95 300.0 tok/s · 样本 2 · 请求 3",
        "P50 80.0 tok/s · P95 250.0 tok/s · 样本 3 · 请求 4"
      ]);
      expect(speed.textContent).not.toContain("未识别模型");
      await act(async () => { rows[1].querySelector<HTMLButtonElement>(".analytics-drilldown")!.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, model: "gpt-a" });
      await act(async () => { rows[0].querySelector<HTMLButtonElement>(".analytics-drilldown")!.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, model: "claude-b" });

      const slowest = panels.find((panel) => panel.querySelector("h3")?.textContent === "最慢生成")!;
      expect(slowest.querySelector(".analytics-panel-meta")?.textContent).toBe("生成速度最低 Top 5 · 点击在日志中打开");
      const items = [...slowest.querySelectorAll<HTMLButtonElement>(".analytics-slowest-item")];
      expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
        "在日志中打开请求 g-3",
        "在日志中打开请求 g-2"
      ]);
      expect(items.map((item) => item.querySelector(".analytics-slowest-duration")?.textContent)).toEqual(["100.0 tok/s", "200.0 tok/s"]);
      expect(items[0].textContent).toContain("gpt-a");
      expect(items[0].textContent).toContain("总耗时 1.00s");
      expect(items[1].textContent).toContain("总耗时 500ms · 首响应 100ms");
      await act(async () => { items[0].click(); });
      expect(onOpenLog).toHaveBeenCalledWith("g-3");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("search recovery panel", () => {
  it("renders the summary, reasons and drilldowns to the logs page", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.search_recovery = {
      requests: 3, success_requests: 2, failed_requests: 1, running_requests: 0, searches: 4,
      reasons: [
        { reason: "unsupported", requests: 2, failed_requests: 0, searches: 2 },
        { reason: "native_error", requests: 1, failed_requests: 1, searches: 2 }
      ],
      providers: [{ provider: "mysearch", requests: 2 }, { provider: "tavily", requests: 1 }]
    };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const onOpenLogs = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <AnalyticsDashboardPage
          preferences={null}
          onPreferencesChange={() => undefined}
          onNavigate={() => undefined}
          onOpenLogs={onOpenLogs}
        />
      ));
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "搜索回退")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent).toBe("原生搜索失败后由 MCP 接管 · 点击原因查看日志");
      const summary = [...panel.querySelectorAll(".analytics-search-recovery-summary > div")]
        .map((item) => [item.querySelector("dt")?.textContent, item.querySelector("dd")?.textContent]);
      expect(summary).toEqual([
        ["回退请求", "3"], ["成功", "2"], ["失败", "1"], ["MCP 搜索", "4"], ["最终提供方", "MySearch 2 · Tavily 1"]
      ]);
      expect(panel.querySelector(".analytics-search-recovery-summary dd.is-error")?.textContent).toBe("1");
      const rows = [...panel.querySelectorAll(".analytics-distribution-row")];
      expect(rows.map((row) => row.querySelector(".analytics-distribution-label button")?.textContent))
        .toEqual(["原生不支持 ↗", "原生失败 ↗"]);
      expect(rows.map((row) => row.querySelector(":scope > small")?.textContent))
        .toEqual(["失败 0 · MCP 搜索 2", "失败 1 · MCP 搜索 2"]);
      expect(rows[0].querySelector(".analytics-distribution-track .is-error")).toBeNull();
      expect(rows[1].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      await act(async () => { rows[1].querySelector<HTMLButtonElement>(".analytics-drilldown")!.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, searchRecovery: "native_error" });
      const viewAll = [...panel.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "查看全部回退日志")!;
      await act(async () => { viewAll.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, searchRecovery: "any" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the empty state and hides the view-all action when no search fallback was recorded", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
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
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "搜索回退")!;
      expect(panel.querySelector(".analytics-inline-empty")?.textContent).toBe("所选范围没有搜索回退记录");
      expect(panel.querySelector(".analytics-search-recovery")).toBeNull();
      expect([...panel.querySelectorAll("button")].some((button) => button.textContent === "查看全部回退日志")).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
