// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import { AnalyticsDashboardPage } from "../src/ui/analytics/AnalyticsDashboardPage.js";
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
    ...overrides
  };
}

function snapshot(): LogStatsSnapshot {
  const summary: LogStatsSummary = {
    ...metric({ requests: 3, normal_requests: 1, error_requests: 2 }),
    duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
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
    by_endpoint: [{ endpoint: "/responses", requests: 3, error_requests: 2, total_tokens: 0, average_duration_ms: 1_200 }],
    by_status: [
      { status: 502, requests: 2, error_requests: 2, total_tokens: 0, average_duration_ms: 800 },
      { status: 200, requests: 1, error_requests: 0, total_tokens: 0, average_duration_ms: 300 }
    ],
    by_credential: [
      { credential: "primary-a", requests: 2, error_requests: 1, total_tokens: 10, average_duration_ms: 1_500 },
      { credential: null, requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: null }
    ],
    model_mappings: [],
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
      expect(panels[0].querySelector(".analytics-distribution-row > small")?.textContent).toBe("2 错误 · 0 Token · 平均 1.20s");
      expect([...panels[1].querySelectorAll(".analytics-distribution-row > small")].map((small) => small.textContent))
        .toEqual(["2 错误 · 0 Token · 平均 800ms", "0 错误 · 0 Token · 平均 300ms"]);
      expect([...panels[2].querySelectorAll(".analytics-distribution-row > small")].map((small) => small.textContent))
        .toEqual(["1 错误 · 10 Token · 平均 1.50s", "1 错误 · 0 Token"]);
      const endpointButton = panels[0].querySelector<HTMLButtonElement>(".analytics-drilldown")!;
      expect(endpointButton.getAttribute("aria-label")).toBe("查看 /responses 的请求日志");
      await act(async () => { endpointButton.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, search: "/responses" });

      const statusButtons = [...panels[1].querySelectorAll<HTMLButtonElement>(".analytics-drilldown")];
      expect(statusButtons.map((button) => button.textContent)).toEqual(["502 ↗", "200 ↗"]);
      expect(panels[1].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      await act(async () => { statusButtons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, search: "502" });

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
});
