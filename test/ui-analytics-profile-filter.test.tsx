// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import * as analyticsCsv from "../src/ui/analytics/analytics-csv.js";
import { AnalyticsDashboardPage, type AnalyticsPreferences } from "../src/ui/analytics/AnalyticsDashboardPage.js";
import { UsageAnalyticsPage, type UsagePreferences } from "../src/ui/analytics/UsageAnalyticsPage.js";
import {
  analyticsPreferencesHash,
  analyticsPreferencesQuery,
  readAnalyticsPreferencesFromHash,
  readUsagePreferencesFromHash,
  usagePreferencesHash,
  usagePreferencesQuery
} from "../src/ui/analytics/analytics-url.js";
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
    ...metric({ requests: 3 }),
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

const PROFILE_OPTIONS = [
  { value: "codex-a", label: "Codex A", meta: "Codex" },
  { value: "claude-a", label: "Claude A", meta: "Claude" }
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

async function chooseProfile(container: HTMLElement, label: string) {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="档案："]')!;
  expect(trigger).not.toBeNull();
  await act(async () => { trigger.click(); });
  const option = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")]
    .find((item) => item.querySelector("strong")?.textContent === label)!;
  expect(option, label).toBeDefined();
  await act(async () => { option.click(); });
}

describe("analytics profile filter", () => {
  it("scopes the dashboard request and hint to the selected profile", async () => {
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
        profileOptions={PROFILE_OPTIONS}
      />;
    }
    const { container, root } = await mount(<Harness />);
    try {
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ route: undefined, scene: undefined, profileId: undefined }));
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="档案：全部档案"]')!;
      await act(async () => { trigger.click(); });
      expect([...document.body.querySelectorAll(".custom-select-option strong")].map((item) => item.textContent))
        .toEqual(["全部档案", "Codex A", "Claude A", "未记录档案"]);
      await act(async () => { trigger.click(); });
      await chooseProfile(container, "Codex A");
      expect(changes.at(-1)?.profileFilter).toBe("codex-a");
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ profileId: "codex-a" }));
      expect(container.querySelector('button[aria-label="档案：Codex A"]')).not.toBeNull();
      expect(container.textContent).toContain("仅统计 档案：Codex A · 下钻日志自动带上筛选");

      await chooseProfile(container, "未记录档案");
      expect(changes.at(-1)?.profileFilter).toBeNull();
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ profileId: null }));
      expect(container.textContent).toContain("仅统计 档案：未记录档案 · 下钻日志自动带上筛选");

      const routeGroup = container.querySelector('[aria-label="通道筛选"]')!;
      await act(async () => button(routeGroup, "Claude").click());
      expect(changes.at(-1)).toMatchObject({ routeFilter: "claude", profileFilter: null });
      expect(container.textContent).toContain("仅统计 Claude 通道 · 档案：未记录档案 · 下钻日志自动带上筛选");

      await chooseProfile(container, "全部档案");
      expect(changes.at(-1)?.profileFilter).toBeUndefined();
      expect(stats).toHaveBeenLastCalledWith("24h", expect.objectContaining({ profileId: undefined }));
      await act(async () => button(routeGroup, "全部通道").click());
      expect(container.textContent).not.toContain("仅统计");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the profile distribution panel and opens logs filtered by profile", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.by_profile = [
      { profile_id: "codex-a", profile_name: "Codex A", requests: 2, error_requests: 1,
        usage_observed_requests: 2, input_tokens: 100, output_tokens: 0, cache_read_tokens: 40,
        cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 15,
        average_duration_ms: 25, average_generation_tps: null },
      { profile_id: null, profile_name: null, requests: 1, error_requests: 0,
        usage_observed_requests: 1, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
        cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 2,
        average_duration_ms: 5, average_generation_tps: null }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: "24h", loading: false, error: null, refresh: vi.fn()
    });
    const onOpenLogs = vi.fn();
    const { container, root } = await mount(<AnalyticsDashboardPage
      preferences={BASE_ANALYTICS}
      onPreferencesChange={() => undefined}
      onNavigate={() => undefined}
      onOpenLogs={onOpenLogs}
      profileOptions={PROFILE_OPTIONS}
    />);
    try {
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "档案分布")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent).toBe("请求量 Top 12 · 含未记录档案 · 点击查看该档案日志");
      const rows = [...panel.querySelectorAll(".analytics-distribution-row")];
      expect(rows.map((row) => row.querySelector(".analytics-distribution-label button")?.textContent))
        .toEqual(["Codex A · Codex ↗", "未记录档案 ↗"]);
      expect(rows.map((row) => row.querySelector(".analytics-share-label")?.textContent)).toEqual(["66.7%", "33.3%"]);
      expect(rows.map((row) => row.querySelector(":scope > small")?.textContent))
        .toEqual(["1 错误 · 15 Token · 缓存 40.0% · 平均 25ms", "0 错误 · 2 Token · 平均 5ms"]);
      expect(rows[0].querySelector(".analytics-distribution-track .is-error")).not.toBeNull();
      expect(rows[1].querySelector(".analytics-distribution-track .is-error")).toBeNull();
      const buttons = rows.map((row) => row.querySelector<HTMLButtonElement>(".analytics-drilldown")!);
      expect(buttons[0].getAttribute("aria-label")).toBe("查看 Codex A · Codex 的请求日志");
      await act(async () => { buttons[0].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, profile_id: "codex-a" });
      await act(async () => { buttons[1].click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, profile_id: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the usage profile panel with sortable token metrics, CSV export and profile drilldown", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.range = analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to);
    data.by_profile = [
      { profile_id: "codex-a", profile_name: "Codex A", requests: 3, error_requests: 1,
        usage_observed_requests: 3, input_tokens: 100, output_tokens: 20, cache_read_tokens: 40,
        cache_creation_tokens: 5, reasoning_tokens: 2, total_tokens: 130,
        average_duration_ms: 120, average_generation_tps: 30 },
      { profile_id: null, profile_name: null, requests: 1, error_requests: 0,
        usage_observed_requests: 1, input_tokens: 50, output_tokens: 10, cache_read_tokens: 0,
        cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 60,
        average_duration_ms: 40, average_generation_tps: null }
    ];
    const download = vi.spyOn(analyticsCsv, "downloadUsageProfileCsv").mockImplementation(() => undefined);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data, preset: null, loading: false, error: null, refresh: vi.fn()
    });
    const onOpenLogs = vi.fn();
    const changes: UsagePreferences[] = [];
    function Harness() {
      const [preferences, setPreferences] = useState<UsagePreferences>(BASE_USAGE);
      return <UsageAnalyticsPage
        preferences={preferences}
        onPreferencesChange={(next) => { changes.push(next); setPreferences(next); }}
        onNavigate={() => undefined}
        onOpenLogs={onOpenLogs}
        profileOptions={PROFILE_OPTIONS}
      />;
    }
    const { container, root } = await mount(<Harness />);
    try {
      const panel = [...container.querySelectorAll(".analytics-panel")]
        .find((element) => element.querySelector("h3")?.textContent === "档案用量")!;
      expect(panel).not.toBeUndefined();
      expect(panel.querySelector(".analytics-panel-meta")?.textContent)
        .toBe("请求量 Top 12 · 含未记录档案 · Token 构成 / 缓存命中率 / 平均耗时 / 生成速度 · 点击表头排序 · 点击档案查看日志");
      const rows = () => [...panel.querySelectorAll("tbody tr")]
        .map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
      expect(rows().map((cells) => cells[0])).toEqual(["Codex A · Codex ↗", "未记录档案 ↗"]);
      expect(rows()[0].slice(1)).toEqual(["3", "1", "100", "20", "40", "5", "40.0%", "130", "120ms", "30.0 tok/s"]);
      expect(rows()[1].slice(1)).toEqual(["1", "0", "50", "10", "0", "0", "0.0%", "60", "40ms", "-"]);

      const header = [...panel.querySelectorAll<HTMLButtonElement>("th button")]
        .find((item) => item.textContent?.includes("总 Token"))!;
      await act(async () => { header.click(); });
      expect(changes.at(-1)?.profileSort).toEqual({ key: "total_tokens", direction: "descending" });
      await act(async () => { header.click(); });
      expect(changes.at(-1)?.profileSort).toEqual({ key: "total_tokens", direction: "ascending" });
      expect(rows().map((cells) => cells[0])).toEqual(["未记录档案 ↗", "Codex A · Codex ↗"]);

      const exportButton = panel.querySelector<HTMLButtonElement>('button[aria-label="导出档案用量 CSV"]')!;
      await act(async () => { exportButton.click(); });
      expect(download).toHaveBeenCalledTimes(1);
      expect(download.mock.calls[0][0].map((row) => row.profile_id)).toEqual([null, "codex-a"]);

      const drillButton = [...panel.querySelectorAll<HTMLButtonElement>(".analytics-drilldown")]
        .find((item) => item.textContent?.includes("Codex A"))!;
      await act(async () => { drillButton.click(); });
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...data.range, profile_id: "codex-a" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("round-trips the usage profile table sort through the usage hash", () => {
    const defaults = { ...analyticsData.defaultUsageDates(), routeFilter: "all" as const };
    const defaultSort = { key: "requests" as const, direction: "descending" as const };
    const sorted = {
      ...defaults, granularity: "day" as const, endpointMeasure: "requests" as const,
      modelSort: defaultSort, profileSort: { key: "total_tokens" as const, direction: "ascending" as const }
    };
    expect(usagePreferencesQuery(sorted)).toBe("profile_sort=total_tokens&profile_dir=asc");
    expect(usagePreferencesHash(sorted, "#usage")).toBe("#usage?profile_sort=total_tokens&profile_dir=asc");
    expect(readUsagePreferencesFromHash(usagePreferencesHash(sorted, "#usage")!)).toEqual(sorted);
    expect(readUsagePreferencesFromHash("#usage?profile_sort=unknown&profile_dir=sideways")).toBeNull();
  });

  it("scopes the usage page request to the selected profile and gates export until it loads", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", Observer);
    const data = snapshot();
    data.range = analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to);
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
        profileOptions={PROFILE_OPTIONS}
      />;
    }
    const { container, root } = await mount(<Harness />);
    try {
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to),
        expect.objectContaining({ view: "usage", route: undefined, scene: undefined, profileId: undefined })
      );
      expect(button(container, "导出 CSV").disabled).toBe(false);
      await chooseProfile(container, "Codex A");
      expect(changes.at(-1)?.profileFilter).toBe("codex-a");
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to),
        expect.objectContaining({ view: "usage", profileId: "codex-a" })
      );
      expect(container.querySelector(".usage-range-notice")).not.toBeNull();
      expect(button(container, "导出 CSV").disabled).toBe(true);

      const scoped = snapshot();
      scoped.range = { ...analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to), profile_id: "codex-a" };
      scoped.trend = [{ bucket_start: "2026-08-01T00:00:00.000Z", ...metric({ requests: 1 }) }];
      stats.mockReturnValue({ data: scoped, preset: null, loading: false, error: null, refresh: vi.fn() });
      await chooseProfile(container, "Codex A");
      expect(container.querySelector(".usage-range-notice")).toBeNull();
      expect(button(container, "导出 CSV").disabled).toBe(false);
      await act(async () => button(container, "查看该统计范围日志").click());
      expect(onOpenLogs).toHaveBeenLastCalledWith({ ...scoped.range, profile_id: "codex-a" });

      await chooseProfile(container, "未记录档案");
      expect(changes.at(-1)?.profileFilter).toBeNull();
      expect(stats).toHaveBeenLastCalledWith(
        analyticsData.dateInputsToRange(USAGE_DATES.from, USAGE_DATES.to),
        expect.objectContaining({ view: "usage", profileId: null })
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("sends profile_id to the stats API including the unrecorded group", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(snapshot()));
    await analyticsData.fetchLogStats("24h", false, undefined, undefined, undefined, undefined, undefined, "codex-a");
    let params = new URL(String(fetcher.mock.calls[0][0]), "http://localhost").searchParams;
    expect(params.get("profile_id")).toBe("codex-a");
    await analyticsData.fetchLogStats("24h", false, undefined, undefined, undefined, undefined, undefined, null);
    params = new URL(String(fetcher.mock.calls[1][0]), "http://localhost").searchParams;
    expect(params.has("profile_id")).toBe(true);
    expect(params.get("profile_id")).toBe("");
  });

  it("round-trips profile_id through analytics and usage URL preferences", () => {
    const dashboard = { ...BASE_ANALYTICS, profileFilter: "codex-a" };
    expect(analyticsPreferencesQuery(dashboard)).toBe("profile_id=codex-a");
    expect(analyticsPreferencesHash(dashboard, "#analytics")).toBe("#analytics?profile_id=codex-a");
    expect(readAnalyticsPreferencesFromHash(analyticsPreferencesHash(dashboard, "#analytics")!)).toEqual(dashboard);
    expect(readAnalyticsPreferencesFromHash("#analytics?profile_id=")).toEqual({
      ...BASE_ANALYTICS, profileFilter: null
    });
    expect(analyticsPreferencesQuery({ ...BASE_ANALYTICS, profileFilter: null })).toBe("profile_id=");
    expect(analyticsPreferencesHash({ ...BASE_ANALYTICS, profileFilter: null }, "#analytics")).toBe("#analytics?profile_id=");
    expect(readAnalyticsPreferencesFromHash("#analytics?profile_id=")).toEqual({
      ...BASE_ANALYTICS, profileFilter: null
    });

    const defaults = { ...analyticsData.defaultUsageDates(), routeFilter: "all" as const };
    const defaultSort = { key: "requests" as const, direction: "descending" as const };
    const usage = { ...defaults, granularity: "day" as const, endpointMeasure: "requests" as const, modelSort: defaultSort, profileFilter: "claude-a" };
    expect(usagePreferencesQuery(usage)).toBe("profile_id=claude-a");
    expect(usagePreferencesHash(usage, "#usage")).toBe("#usage?profile_id=claude-a");
    expect(readUsagePreferencesFromHash("#usage?profile_id=claude-a")).toEqual(usage);
    expect(readUsagePreferencesFromHash("#usage?profile_id=")).toMatchObject({ profileFilter: null });
    expect(usagePreferencesQuery({ ...usage, profileFilter: null })).toBe("profile_id=");
  });
});
