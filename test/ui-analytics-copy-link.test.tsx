// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import { AnalyticsDashboardPage } from "../src/ui/analytics/AnalyticsDashboardPage.js";
import { UsageAnalyticsPage } from "../src/ui/analytics/UsageAnalyticsPage.js";
import type { LogStatsMetric, LogStatsSnapshot, LogStatsSummary } from "../src/shared/types.js";

class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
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
    ...metric({ requests: 1 }),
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
    trend: [], by_route: [], by_host: [], by_model: [], by_endpoint: [], by_status: [], by_credential: [],
    by_outcome: [], by_result_category: [], by_scene: [], by_profile: [], scene_trend: [], by_error: [],
    search_recovery: { requests: 0, success_requests: 0, failed_requests: 0, running_requests: 0, searches: 0, reasons: [], providers: [] },
    duration_histogram: [], first_token_histogram: [], post_first_token_histogram: [], generation_tps_histogram: [],
    slowest_requests: [], slowest_first_token_requests: [], slowest_post_first_token_requests: [], slowest_generation_requests: [],
    model_mappings: [], overview: null
  };
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const clipboard = { writeText: vi.fn(writeText) };
  Object.defineProperty(window.navigator, "clipboard", { value: clipboard, configurable: true });
  return clipboard;
}

describe("analytics view link copy buttons", () => {
  it("copies the current analytics hash link and resets the copied feedback", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    window.history.replaceState(null, "", "/#analytics?preset=7d&sort=duration_p95_ms&dir=asc");
    const clipboard = stubClipboard(async () => undefined);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data: snapshot(), preset: "7d", loading: false, error: null, refresh: vi.fn()
    });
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
      const button = container.querySelector<HTMLButtonElement>('button[aria-label="复制当前分析视图链接"]')!;
      expect(button).not.toBeNull();
      expect(button.textContent).toBe("复制视图链接");
      expect(button.classList.contains("is-copied")).toBe(false);

      await act(async () => { button.click(); });
      expect(clipboard.writeText).toHaveBeenCalledWith(window.location.href);
      expect(clipboard.writeText.mock.calls[0][0]).toContain("#analytics?preset=7d&sort=duration_p95_ms&dir=asc");
      expect(button.textContent?.startsWith("已复制")).toBe(true);
      expect(button.classList.contains("is-copied")).toBe(true);
      expect(button.querySelector('[role="status"]')?.textContent).toBe("已复制视图链接");

      await act(async () => { vi.advanceTimersByTime(1600); });
      expect(button.textContent).toBe("复制视图链接");
      expect(button.classList.contains("is-copied")).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("announces clipboard failures on the analytics header button", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    stubClipboard(async () => { throw new Error("denied"); });
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data: snapshot(), preset: null, loading: false, error: null, refresh: vi.fn()
    });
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
      const button = container.querySelector<HTMLButtonElement>('button[aria-label="复制当前分析视图链接"]')!;
      await act(async () => { button.click(); });
      expect(button.textContent).toContain("复制视图链接");
      const status = button.querySelector('[role="status"]')!;
      expect(status.textContent).toBe("复制失败：denied");
      expect(status.className).toBe("copy-action-feedback");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers the same copy link button on the usage page", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    window.history.replaceState(null, "", "/#usage?granularity=hour");
    const clipboard = stubClipboard(async () => undefined);
    const usage = {
      view: "usage" as const,
      generated_at: "2026-08-07T03:00:00.000Z",
      range: { from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T03:00:00.000Z" },
      retained_range: { oldest_at: null, newest_at: null },
      summary: { ...metric(), average_rpm: 0, average_tpm: 0 },
      trend: [], by_model: [], by_endpoint: [], by_profile: [], overview: null
    };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data: usage, preset: null, loading: false, error: null, refresh: vi.fn()
    });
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
      const button = container.querySelector<HTMLButtonElement>('button[aria-label="复制当前用量视图链接"]')!;
      expect(button).not.toBeNull();
      expect(button.textContent).toBe("复制视图链接");
      await act(async () => { button.click(); });
      expect(clipboard.writeText).toHaveBeenCalledWith(window.location.href);
      expect(button.textContent?.startsWith("已复制")).toBe(true);
      expect(button.querySelector('[role="status"]')?.textContent).toBe("已复制用量视图链接");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
