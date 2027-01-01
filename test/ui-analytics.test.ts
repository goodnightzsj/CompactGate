import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  LogStatsMetric,
  LogStatsSnapshot,
  LogStatsSummary
} from "../src/shared/types.js";
import {
  dateInputsToRange,
  durationBucketLabel,
  fetchLogStats,
  formatGenerationSpeed,
  groupSceneTrend,
  groupTrend,
  hourlyProfile,
  percentChangeLabel,
  periodDeltaLabel,
  platformBreakdown,
  rangeForPreset,
  trendBucketRange,
  trendPeriodLogFilter,
  speedBucketLabel
} from "../src/ui/analytics/analytics-data.js";
import {
  distributionCsv,
  distributionRow,
  endpointLatencyCsv,
  hourProfileCsv,
  modelLatencyCsv,
  modelPathCsv,
  profileDistributionCsv,
  searchRecoveryCsv,
  trendCsv,
  usageCsv,
  usageModelCsv,
  sceneTrendCsv
} from "../src/ui/analytics/analytics-csv.js";
import * as analyticsData from "../src/ui/analytics/analytics-data.js";
import {
  AnalyticsDurationHistogram,
  AnalyticsHourProfile,
  AnalyticsSpeedHistogram,
  AnalyticsTokenBreakdownChart,
  AnalyticsTrendChart
} from "../src/ui/analytics/AnalyticsCharts.js";
import {
  AnalyticsDistribution,
  AnalyticsModelSpeed,
  AnalyticsRefreshStatus,
  AnalyticsSlowestRequests,
  cacheHitRate,
  speedPair
} from "../src/ui/analytics/AnalyticsShared.js";
import { AnalyticsDashboardPage } from "../src/ui/analytics/AnalyticsDashboardPage.js";
import { UsageAnalyticsPage } from "../src/ui/analytics/UsageAnalyticsPage.js";
import { DateRangePicker } from "../src/ui/analytics/DateRangePicker.js";
import { formatCompactMetricNumber } from "../src/ui/shared/format.js";

afterEach(() => vi.restoreAllMocks());
const pageProps = { preferences: null, onPreferencesChange: vi.fn(), onNavigate: vi.fn(), onOpenLogs: vi.fn() };

describe("analytics data helpers", () => {
  it("uses the full snapshot denominator rather than the truncated ranking total", () => {
    const markup = renderToStaticMarkup(createElement(AnalyticsDistribution, {
      total: 100,
      rows: [{ label: "first", value: 25 }, { label: "second", value: 10 }]
    }));
    expect(markup).toContain("25.0%");
    expect(markup).toContain("10.0%");
    expect(markup).toContain("--analytics-share:25%");
    const empty = renderToStaticMarkup(createElement(AnalyticsDistribution, { total: 0, rows: [{ label: "no usage", value: 0 }] }));
    expect(empty).not.toMatch(/NaN|Infinity/);
    expect(empty).toContain("--analytics-share:0%");
  });

  it("paginates long usage tables without truncating CSV data", () => {
    const data = snapshot([{ bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 1 }) }]);
    data.range = dateInputsToRange("2026-08-01", "2026-08-07");
    data.summary.requests = 1;
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data, preset: null, loading: false, error: null, refresh: vi.fn() });
    const markup = renderToStaticMarkup(createElement(UsageAnalyticsPage, { ...pageProps,
      preferences: { from: "2026-08-01", to: "2026-08-07", granularity: "hour", endpointMeasure: "requests", modelSort: { key: "requests", direction: "descending" }, routeFilter: "all" }
    }));
    const table = markup.split('analytics-usage-table')[1].split('</table>')[0];
    expect(table.match(/<tr>/g)).toHaveLength(25);
    expect(markup).toContain('aria-label="时段页码"');
    expect(markup).toContain("第 1 / 7 页");
    expect(usageCsv(groupTrend(data, "hour")).trim().split("\n")).toHaveLength(169);
  });
  it("resolves rolling ranges on every request without moving fixed usage dates", async () => {
    const fixed = dateInputsToRange("2026-08-01", "2026-08-07");
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(snapshot([]))));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-14T02:00:00.000Z"));
    await fetchLogStats("24h", { includeOverview: true });
    await fetchLogStats(fixed);
    clock.mockReturnValue(Date.parse("2026-09-14T02:01:00.000Z"));
    await fetchLogStats("24h", { includeOverview: true });
    await fetchLogStats(fixed);
    const queries = fetcher.mock.calls.map(([url]) => new URL(String(url), "https://synthetic.example").searchParams);
    expect(queries[0].get("to")).toBe("2026-09-14T02:00:00.000Z");
    expect(queries[2].get("to")).toBe("2026-09-14T02:01:00.000Z");
    expect(queries[2].get("from")).toBe("2026-09-13T02:01:00.000Z");
    expect(queries[2].get("overview")).toBe("1");
    expect(queries[2].get("calendar_tz")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(Object.fromEntries(queries[1])).toEqual(fixed);
    expect(Object.fromEntries(queries[3])).toEqual(fixed);
  });

  it("requests the smaller usage view and renders its omitted dashboard fields", async () => {
    const full = snapshot([]);
    const usage = {
      view: "usage" as const, generated_at: full.generated_at, range: full.range,
      retained_range: full.retained_range, trend: full.trend, by_model: full.by_model,
      by_endpoint: full.by_endpoint, by_profile: [], overview: null,
      summary: { ...metric(), average_rpm: 0, average_tpm: 0 }
    };
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(usage));
    expect(await fetchLogStats(full.range, { view: "usage" })).toEqual(usage);
    const query = new URL(String(fetcher.mock.calls[0][0]), "https://synthetic.example").searchParams;
    expect(query.get("view")).toBe("usage");
    expect(query.has("overview")).toBe(false);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: usage, preset: null, loading: false, error: null, refresh: vi.fn() });
    expect(renderToStaticMarkup(createElement(UsageAnalyticsPage, pageProps))).toContain("保留日志用量");
  });

  it("adds the route scope only when the filter is set", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(snapshot([])));
    await fetchLogStats("24h", { view: "usage", compare: "previous", route: "claude" });
    await fetchLogStats("24h");
    const queries = fetcher.mock.calls.map(([url]) => new URL(String(url), "https://synthetic.example").searchParams);
    expect(queries[0].get("route")).toBe("claude");
    expect(queries[0].get("view")).toBe("usage");
    expect(queries[0].get("compare")).toBe("previous");
    expect(queries[1].has("route")).toBe(false);
  });

  it("adds the Claude scene scope only when the filter is set", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(snapshot([])));
    await fetchLogStats("24h", { includeOverview: true, compare: "previous", route: "claude", scene: "background" });
    await fetchLogStats("24h", { includeOverview: true });
    const queries = fetcher.mock.calls.map(([url]) => new URL(String(url), "https://synthetic.example").searchParams);
    expect(queries[0].get("scene")).toBe("background");
    expect(queries[0].get("route")).toBe("claude");
    expect(queries[0].get("overview")).toBe("1");
    expect(queries[1].has("scene")).toBe(false);
  });

  it("adds the request status scope only when the filter is set", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(snapshot([])));
    await fetchLogStats("24h", { compare: "previous", route: "claude", scene: "background", profileId: "codex-a", status: "error" });
    await fetchLogStats("24h");
    const queries = fetcher.mock.calls.map(([url]) => new URL(String(url), "https://synthetic.example").searchParams);
    expect(queries[0].get("status")).toBe("error");
    expect(queries[0].get("profile_id")).toBe("codex-a");
    expect(queries[0].get("scene")).toBe("background");
    expect(queries[1].has("status")).toBe(false);
  });

  it("adds the response model scope only when the filter is set", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(snapshot([])));
    await fetchLogStats("24h", { compare: "previous", route: "claude", scene: "background", profileId: "codex-a", status: "error", model: "alpha" });
    await fetchLogStats("24h", { model: null });
    await fetchLogStats("24h");
    const queries = fetcher.mock.calls.map(([url]) => new URL(String(url), "https://synthetic.example").searchParams);
    expect(queries[0].get("model")).toBe("alpha");
    expect(queries[0].get("status")).toBe("error");
    expect(queries[1].has("model")).toBe(true);
    expect(queries[1].get("model")).toBe("");
    expect(queries[2].has("model")).toBe(false);
  });

  it("labels the previous-period delta and requests it only when asked", async () => {
    expect(periodDeltaLabel(10, undefined)).toBeNull();
    expect(periodDeltaLabel(0, 0)).toBe("较上一周期持平");
    expect(periodDeltaLabel(5, 0)).toBe("上一周期无数据");
    expect(periodDeltaLabel(100, 100)).toBe("较上一周期持平");
    expect(periodDeltaLabel(112, 100)).toBe("较上一周期 +12.0%");
    expect(periodDeltaLabel(87, 100)).toBe("较上一周期 -13.0%");
    expect(percentChangeLabel(0, 0)).toBe("持平");
    expect(percentChangeLabel(5, 0)).toBeNull();
    expect(percentChangeLabel(112, 100)).toBe("+12.0%");
    expect(percentChangeLabel(100, 100)).toBe("持平");
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(snapshot([])));
    await fetchLogStats("24h", { includeOverview: true, compare: "previous" });
    await fetchLogStats("24h", { includeOverview: true });
    const first = new URL(String(fetcher.mock.calls[0][0]), "https://synthetic.example").searchParams;
    const second = new URL(String(fetcher.mock.calls[1][0]), "https://synthetic.example").searchParams;
    expect(first.get("compare")).toBe("previous");
    expect(second.has("compare")).toBe(false);
  });

  it("renders previous-period deltas on the history metrics", () => {
    const stats = snapshot([{ bucket_start: "2026-08-07T02:00:00.000Z", ...metric({ requests: 15, error_requests: 3, total_tokens: 900 }) }]);
    stats.summary = { ...stats.summary, requests: 15, error_requests: 3, total_tokens: 900 };
    stats.previous = {
      from: "2026-08-06T21:00:00.000Z",
      to: "2026-08-07T00:00:00.000Z",
      summary: { ...stats.summary, requests: 10, error_requests: 6, total_tokens: 600 }
    };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });
    const markup = renderToStaticMarkup(createElement(AnalyticsDashboardPage, pageProps));
    expect(markup).toContain("较上一周期 +50.0%");
    expect(markup).toContain("较上一周期 -50.0%");
    expect(markup).toContain('class="analytics-metric-delta"');
  });

  it("renders previous-period deltas on the usage summary cards", () => {
    const base = snapshot([]);
    const summary = { ...metric({ requests: 10, total_tokens: 900 }), average_rpm: 0, average_tpm: 0 };
    const usage = {
      view: "usage" as const,
      generated_at: base.generated_at,
      range: base.range,
      retained_range: base.retained_range,
      trend: base.trend,
      by_model: base.by_model,
      by_endpoint: base.by_endpoint,
      by_profile: [],
      overview: null,
      summary,
      previous: {
        from: "2026-08-06T21:00:00.000Z",
        to: "2026-08-07T00:00:00.000Z",
        summary: { ...summary, requests: 5, total_tokens: 600 }
      }
    };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: usage, preset: null, loading: false, error: null, refresh: vi.fn() });
    const markup = renderToStaticMarkup(createElement(UsageAnalyticsPage, pageProps));
    expect(markup).toContain("较上一周期 +50.0%");
    expect(markup).toContain("较上一周期 +100.0%");
    expect(markup).toContain('class="analytics-metric-delta"');
  });

  it("formats analytics-scale values without changing precise formatters", () => {
    expect(formatCompactMetricNumber(999)).toBe("999");
    expect(formatCompactMetricNumber(1_900_000)).toBe("1.9M");
    expect(formatCompactMetricNumber(2_360_000_000)).toBe("2.4B");
  });

  it("formats generation speed in tokens per second with one decimal and a null dash", () => {
    expect(formatGenerationSpeed(null)).toBe("-");
    expect(formatGenerationSpeed(0)).toBe("0.0 tok/s");
    expect(formatGenerationSpeed(42.5)).toBe("42.5 tok/s");
    expect(formatGenerationSpeed(1_234.56)).toBe("1,234.6 tok/s");
    expect(speedPair(null, null)).toBe("- / -");
    expect(speedPair(40, 55.2)).toBe("40.0 tok/s / 55.2 tok/s");
  });

  it("labels generation speed histogram buckets in tokens per second", () => {
    expect(speedBucketLabel({ min_tps: 0, max_tps: 10 })).toBe("< 10");
    expect(speedBucketLabel({ min_tps: 10, max_tps: 30 })).toBe("10–30");
    expect(speedBucketLabel({ min_tps: 30, max_tps: 60 })).toBe("30–60");
    expect(speedBucketLabel({ min_tps: 60, max_tps: 120 })).toBe("60–120");
    expect(speedBucketLabel({ min_tps: 120, max_tps: 240 })).toBe("120–240");
    expect(speedBucketLabel({ min_tps: 240, max_tps: null })).toBe("≥ 240");
  });

  it("uses the shared cache rate formula for overall and model metrics", () => {
    expect(cacheHitRate(100, 42)).toBe("42.0%");
    expect(cacheHitRate(100, 120)).toBe("100.0%");
    expect(cacheHitRate(0, 0)).toBe("-");
  });

  it("groups primary and compact traffic as GPT while keeping Claude separate", () => {
    const rows = [
      { route: "primary" as const, ...metric({ requests: 3, error_requests: 1, total_tokens: 30, average_duration_ms: 1_000 }) },
      { route: "compact" as const, ...metric({ requests: 2, total_tokens: 20, average_duration_ms: 2_000 }) },
      { route: "claude" as const, ...metric({ requests: 4, total_tokens: 40 }) }
    ];

    expect(platformBreakdown(rows)).toEqual([
      { label: "GPT", requests: 5, error_requests: 1, total_tokens: 50, average_duration_ms: 1_400 },
      { label: "Claude", requests: 4, error_requests: 0, total_tokens: 40, average_duration_ms: null }
    ]);
  });

  it("renders the custom range trigger without native date inputs", () => {
    const markup = renderToStaticMarkup(createElement(DateRangePicker, {
      from: "2026-08-01",
      to: "2026-08-07",
      onApply: () => undefined
    }));

    expect(markup).toContain("日期范围");
    expect(markup).toContain("aria-haspopup=\"dialog\"");
    expect(markup).not.toContain("type=\"date\"");
  });

  it("renders token components and cache rate with exact point details", () => {
    const stats = snapshot([
      {
        bucket_start: "2026-08-07T00:00:00.000Z",
        ...metric({
          input_tokens: 1_000,
          output_tokens: 50,
          cache_read_tokens: 500,
          cache_creation_tokens: 100,
          total_tokens: 1_150
        })
      }
    ]);
    const markup = renderToStaticMarkup(createElement(AnalyticsTokenBreakdownChart, {
      points: groupTrend(stats, "hour")
    }));

    expect(markup).toContain("缓存创建");
    expect(markup).toContain("缓存率");
    expect(markup).toContain("输入 1,000");
    expect(markup).toContain("缓存率 50.0%");
    expect(markup).toContain("左轴为 Token，右轴为缓存率");
    expect(markup).toContain(">缓存率 (%)</text>");
    expect(markup).toContain('type="range"');
    expect(markup).toContain('aria-label="Token 明细时段"');
    expect(markup).toContain('aria-label="显示的 Token 系列"');
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(4);
    expect(markup).not.toContain("查看该时段日志");
    const points = groupTrend(stats, "hour");
    const withDrilldown = renderToStaticMarkup(createElement(AnalyticsTokenBreakdownChart, {
      points,
      onOpenPeriodLogs: () => undefined
    }));
    expect(withDrilldown).toContain('class="btn btn-sm analytics-trend-open"');
    expect(withDrilldown).toContain(`aria-label="查看 ${points[points.length - 1].label} 的请求日志"`);
    expect(withDrilldown).toContain("查看该时段日志");
  });

  it("overlays cache percentages on the full token plot with independent scales", () => {
    const markup = renderToStaticMarkup(createElement(AnalyticsTokenBreakdownChart, {
      points: [0, 500, 1_000].map((cached, index) => ({
        ...metric({ input_tokens: 1_000, output_tokens: 500, cache_read_tokens: cached }),
        key: String(index), label: String(index),
        duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null,
        generation_p50_tps: null, generation_p95_tps: null
      }))
    }));
    const coordinates = (tone: string) => {
      const points = markup.match(new RegExp(`<polyline class="analytics-chart-line ${tone}" points="([^"]+)"`));
      expect(points).not.toBeNull();
      return points![1].split(" ").map((point) => point.split(",").map(Number));
    };
    const input = coordinates("is-input");
    const output = coordinates("is-output");
    const zero = coordinates("is-cache-creation");
    expect(coordinates("is-cache-rate")).toEqual([
      [input[0][0], zero[0][1]],
      [input[1][0], output[1][1]],
      [input[2][0], input[2][1]]
    ]);
    expect(markup).toContain(">0%</text>");
    expect(markup).toContain(">100%</text>");
    expect(markup).toContain("缓存率 100.0%");
  });

  it("exposes an exact, keyboard-operable request readout", () => {
    const stats = snapshot([{ bucket_start: "2026-08-07T02:00:00.000Z", ...metric({ requests: 12, error_requests: 2 }) }]);
    const points = groupTrend(stats, "hour");
    const markup = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points, metric: "requests" }));
    expect(markup).toContain('aria-label="请求趋势时段"');
    expect(markup).toContain("12 请求，错误 2");
    expect(markup).toContain('max="2"');
    expect(markup).not.toContain("查看该时段日志");
    const withDrilldown = renderToStaticMarkup(createElement(AnalyticsTrendChart, {
      points,
      metric: "requests",
      onOpenPeriodLogs: () => undefined
    }));
    expect(withDrilldown).toContain('class="btn btn-sm analytics-trend-open"');
    expect(withDrilldown).toContain(`aria-label="查看 ${points[points.length - 1].label} 的请求日志"`);
    expect(withDrilldown).toContain("查看该时段日志");
  });

  it("folds hourly buckets into a local hour-of-day profile and renders the peak summary", () => {
    const local = (day: number, hour: number) => new Date(2026, 7, day, hour, 0, 0, 0).toISOString();
    const profile = hourlyProfile([
      { bucket_start: local(7, 14), ...metric({ requests: 3, error_requests: 1, total_tokens: 30 }) },
      { bucket_start: local(8, 14), ...metric({ requests: 1, error_requests: 0, total_tokens: 5 }) },
      { bucket_start: local(7, 3), ...metric({ requests: 2, error_requests: 2, total_tokens: 0 }) }
    ]);
    expect(profile).toHaveLength(24);
    expect(profile[14]).toEqual({ hour: 14, requests: 4, error_requests: 1, total_tokens: 35 });
    expect(profile[3]).toEqual({ hour: 3, requests: 2, error_requests: 2, total_tokens: 0 });
    expect(profile[0]).toEqual({ hour: 0, requests: 0, error_requests: 0, total_tokens: 0 });

    const markup = renderToStaticMarkup(createElement(AnalyticsHourProfile, { buckets: profile }));
    expect(markup).toContain('role="img"');
    expect(markup).toContain("峰值 14 时 4 请求，共 6 请求，3 错误");
    expect(markup).toContain("analytics-hour-error");
    expect((markup.match(/class="analytics-hour-column/g) ?? []).length).toBe(24);
    expect(markup).toContain("峰值 14:00–14:59");
  });

  it("labels duration histogram buckets and summarizes percentile markers", () => {
    expect(durationBucketLabel({ min_ms: 0, max_ms: 100 })).toBe("< 100ms");
    expect(durationBucketLabel({ min_ms: 100, max_ms: 300 })).toBe("100–300ms");
    expect(durationBucketLabel({ min_ms: 300, max_ms: 1_000 })).toBe("300ms–1s");
    expect(durationBucketLabel({ min_ms: 1_000, max_ms: 3_000 })).toBe("1–3s");
    expect(durationBucketLabel({ min_ms: 3_000, max_ms: 10_000 })).toBe("3–10s");
    expect(durationBucketLabel({ min_ms: 10_000, max_ms: 30_000 })).toBe("10–30s");
    expect(durationBucketLabel({ min_ms: 30_000, max_ms: null })).toBe("≥ 30s");
    const buckets = [
      { min_ms: 0, max_ms: 100, requests: 2, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 6, error_requests: 3 },
      { min_ms: 300, max_ms: 1_000, requests: 0, error_requests: 0 },
      { min_ms: 1_000, max_ms: 3_000, requests: 0, error_requests: 0 },
      { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
    ];
    const markup = renderToStaticMarkup(createElement(AnalyticsDurationHistogram, {
      buckets,
      summary: { duration_p50_ms: 240, duration_p95_ms: 1_250, average_duration_ms: 310 }
    }));
    expect(markup).toContain('aria-label="响应耗时分布：P50 240ms，P95 1.25s，峰值 100–300ms 6 请求，共 8 请求，3 错误"');
    expect(markup).toContain("P50 240ms · P95 1.25s · 平均 310ms · 错误以砖红色叠在柱底 · 8 条含耗时样本");
    expect(markup).toContain('title="100–300ms：6 请求，3 错误"');
    expect(markup).toContain("analytics-hour-error");
    expect(markup).toContain("&lt; 100ms");
    expect(markup).toContain("≥ 30s");
    const empty = renderToStaticMarkup(createElement(AnalyticsDurationHistogram, {
      buckets: buckets.map((bucket) => ({ ...bucket, requests: 0, error_requests: 0 })),
      summary: { duration_p50_ms: null, duration_p95_ms: null, average_duration_ms: null }
    }));
    expect(empty).toContain('aria-label="响应耗时分布：所选范围暂无带耗时样本的请求"');
    expect(empty).toContain("所选范围暂无带耗时样本的请求。");
    const clickable = renderToStaticMarkup(createElement(AnalyticsDurationHistogram, {
      buckets,
      summary: { duration_p50_ms: 240, duration_p95_ms: 1_250, average_duration_ms: 310 },
      onOpenBucket: () => undefined
    }));
    expect(clickable).toContain('role="group"');
    expect(clickable).toContain('aria-label="在日志中查看 100–300ms 的请求"');
    expect(clickable).toContain('title="100–300ms：6 请求，3 错误 · 点击在日志中查看"');
    expect(clickable.match(/<button/g) ?? []).toHaveLength(2);
    expect(clickable.match(/class="analytics-hour-column/g) ?? []).toHaveLength(7);
    const firstToken = renderToStaticMarkup(createElement(AnalyticsDurationHistogram, {
      buckets,
      summary: { duration_p50_ms: null, duration_p95_ms: null, average_duration_ms: null, first_token_p50_ms: 180, first_token_p95_ms: 920, average_first_token_ms: 240 },
      metric: "first_token",
      onOpenBucket: () => undefined
    }));
    expect(firstToken).toContain('aria-label="首响应分布：P50 180ms，P95 920ms，峰值 100–300ms 6 请求，共 8 请求，3 错误"');
    expect(firstToken).toContain('aria-label="在日志中查看首响应 100–300ms 的请求"');
    expect(firstToken).toContain('title="首响应 100–300ms：6 请求，3 错误 · 点击在日志中查看"');
    expect(firstToken).toContain("8 条含首响应样本");
    const postFirstToken = renderToStaticMarkup(createElement(AnalyticsDurationHistogram, {
      buckets,
      summary: { duration_p50_ms: null, duration_p95_ms: null, average_duration_ms: null, post_first_token_p50_ms: 420, post_first_token_p95_ms: 2_100, average_post_first_token_ms: 610 },
      metric: "post_first_token",
      onOpenBucket: () => undefined
    }));
    expect(postFirstToken).toContain('aria-label="首响应后耗时分布：P50 420ms，P95 2.10s，峰值 100–300ms 6 请求，共 8 请求，3 错误"');
    expect(postFirstToken).toContain('aria-label="在日志中查看首响应后耗时 100–300ms 的请求"');
    expect(postFirstToken).toContain('title="首响应后耗时 100–300ms：6 请求，3 错误 · 点击在日志中查看"');
    expect(postFirstToken).toContain("8 条含首响应后耗时样本");
  });

  it("renders average total duration trends with duration formatting", () => {
    const stats = snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 2, average_duration_ms: 1_500, average_first_token_ms: 400, average_post_first_token_ms: 900 }) },
      { bucket_start: "2026-08-07T01:00:00.000Z", ...metric({ requests: 1, average_duration_ms: 300, average_first_token_ms: 100, average_post_first_token_ms: 200 }) }
    ]);
    const points = groupTrend(stats, "hour");
    expect(points.map((point) => [point.key, point.average_duration_ms, point.average_first_token_ms, point.average_post_first_token_ms])).toEqual([
      ["2026-08-07T00:00:00.000Z", 1_500, 400, 900],
      ["2026-08-07T01:00:00.000Z", 300, 100, 200],
      ["2026-08-07T02:00:00.000Z", null, null, null]
    ]);
    const markup = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points, metric: "average_duration_ms" }));
    expect(markup).toContain('aria-label="平均总耗时、首响应与首响应后趋势"');
    expect(markup).toContain("平均总耗时");
    expect(markup).toContain("平均首响应");
    expect(markup).toContain("平均首响应后");
    expect(markup).toContain("analytics-chart-line is-secondary");
    expect(markup).toContain("analytics-chart-line is-tertiary");
    expect(markup).toContain("1.50s");
    expect(markup).toContain("首响应 400ms");
    expect(markup).toContain("首响应后 900ms");
    expect(markup).toContain('aria-label="耗时趋势时段"');
    expect(markup).not.toContain("is-error");

    const firstOnly = groupTrend(snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 1, average_duration_ms: 800, average_first_token_ms: 300 }) }
    ]), "hour");
    const firstOnlyMarkup = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points: firstOnly, metric: "average_duration_ms" }));
    expect(firstOnlyMarkup).toContain('aria-label="平均总耗时与首响应趋势"');
    expect(firstOnlyMarkup).toContain("is-secondary");
    expect(firstOnlyMarkup).not.toContain("is-tertiary");
    expect(firstOnlyMarkup).not.toContain("平均首响应后");

    const totalsOnly = groupTrend(snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 1, average_duration_ms: 800 }) }
    ]), "hour");
    const totalsMarkup = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points: totalsOnly, metric: "average_duration_ms" }));
    expect(totalsMarkup).toContain('aria-label="平均总耗时趋势"');
    expect(totalsMarkup).not.toContain("is-secondary");
    expect(totalsMarkup).not.toContain("is-tertiary");
    expect(totalsMarkup).not.toContain("平均首响应");

    // Combining hourly buckets into days (no daily_trend) weights each
    // bucket's SQL average by its request count.
    const daily = groupTrend({
      range: { from: "2026-08-07T12:00:00.000Z", to: "2026-08-07T15:00:00.000Z" },
      trend: [
        { bucket_start: "2026-08-07T12:00:00.000Z", ...metric({ requests: 2, average_duration_ms: 1_500, average_post_first_token_ms: 600 }) },
        { bucket_start: "2026-08-07T13:00:00.000Z", ...metric({ requests: 1, average_duration_ms: 300, average_post_first_token_ms: 300 }) }
      ]
    }, "day");
    expect(daily).toHaveLength(1);
    expect(daily[0].average_duration_ms).toBeCloseTo(1_100);
    expect(daily[0].average_post_first_token_ms).toBeCloseTo(500);
  });

  it("folds Claude scene trend rows onto the shared hourly and daily buckets", () => {
    const stats = snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 3 }) },
      { bucket_start: "2026-08-07T01:00:00.000Z", ...metric({ requests: 2 }) }
    ]);
    stats.scene_trend = [
      { bucket_start: "2026-08-07T00:00:00.000Z", scene: "default", requests: 2, error_requests: 1 },
      { bucket_start: "2026-08-07T00:00:00.000Z", scene: "background", requests: 1, error_requests: 0 },
      { bucket_start: "2026-08-07T01:00:00.000Z", scene: "background", requests: 2, error_requests: 0 }
    ];
    expect(groupSceneTrend(stats, "hour").map((bucket) => [bucket.key, bucket.total, bucket.series])).toEqual([
      ["2026-08-07T00:00:00.000Z", 3, [
        { scene: "default", requests: 2, error_requests: 1 },
        { scene: "background", requests: 1, error_requests: 0 }
      ]],
      ["2026-08-07T01:00:00.000Z", 2, [
        { scene: "background", requests: 2, error_requests: 0 }
      ]],
      ["2026-08-07T02:00:00.000Z", 0, []]
    ]);
    const daily = groupSceneTrend({
      ...stats,
      daily_trend: [{ date: "2026-08-07", ...metric({ requests: 5 }) }]
    }, "day");
    expect(daily).toHaveLength(1);
    expect(daily[0].total).toBe(5);
    expect(daily[0].series).toEqual([
      { scene: "default", requests: 2, error_requests: 1 },
      { scene: "background", requests: 3, error_requests: 0 }
    ]);
    const folded = groupSceneTrend({ range: stats.range, trend: stats.trend, scene_trend: stats.scene_trend }, "day");
    expect(folded).toHaveLength(1);
    expect(folded[0].total).toBe(5);
    expect(folded[0].series).toEqual(daily[0].series);
  });

  it("exports trend buckets with request, token, latency and speed columns", () => {
    const stats = snapshot([
      {
        bucket_start: "2026-08-07T00:00:00.000Z",
        ...metric({ requests: 2, normal_requests: 1, error_requests: 1, total_tokens: 30, average_duration_ms: 1200 }),
        duration_p50_ms: 900,
        duration_p95_ms: null
      }
    ]);
    const points = groupTrend(stats, "hour");
    const csv = trendCsv(points);
    expect(csv.charCodeAt(0)).toBe(0xFEFF);
    const lines = csv.slice(1).trim().split("\n");
    expect(lines[0]).toBe("period,requests,normal_requests,error_requests,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,reasoning_tokens,total_tokens,average_duration_ms,average_first_token_ms,average_post_first_token_ms,average_generation_tps,duration_p50_ms,duration_p95_ms,first_token_p50_ms,first_token_p95_ms,post_first_token_p50_ms,post_first_token_p95_ms,generation_p50_tps,generation_p95_tps");
    expect(lines).toHaveLength(points.length + 1);
    const row = lines.find((line) => line.startsWith("2026-08-07T00:00:00.000Z,"))!.split(",");
    expect(row[0]).toBe("2026-08-07T00:00:00.000Z");
    expect(row[1]).toBe("2");
    expect(row[3]).toBe("1");
    expect(row[9]).toBe("30");
    expect(row[10]).toBe("1200");
    expect(row[11]).toBe("");
    expect(row[14]).toBe("900");
    expect(row[15]).toBe("");
  });

  it("converts trend buckets to log drilldown ranges and exports scene CSV", () => {
    expect(trendBucketRange({ key: "2026-08-07T00:00:00.000Z" }, "hour")).toEqual({
      from: "2026-08-07T00:00:00.000Z",
      to: "2026-08-07T01:00:00.000Z"
    });
    const day = trendBucketRange({ key: "2026-08-07" }, "day");
    expect(day.from).toBe(new Date(2026, 7, 7, 0, 0, 0).toISOString());
    expect(day.to).toBe(new Date(2026, 7, 8, 0, 0, 0).toISOString());
    expect(day.calendar_tz).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(trendPeriodLogFilter({ key: "2026-08-07T00:00:00.000Z" }, "hour", {
      calendar_tz: "Asia/Shanghai",
      route: "claude",
      scene: "default",
      profile_id: "profile-a"
    })).toEqual({
      from: "2026-08-07T00:00:00.000Z",
      to: "2026-08-07T01:00:00.000Z",
      route: "claude",
      scene: "default",
      profile_id: "profile-a"
    });
    expect(trendPeriodLogFilter({ key: "2026-08-07" }, "day", { profile_id: null })).toEqual({
      from: new Date(2026, 7, 7, 0, 0, 0).toISOString(),
      to: new Date(2026, 7, 8, 0, 0, 0).toISOString(),
      calendar_tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      profile_id: null
    });
    const lines = sceneTrendCsv([
      {
        key: "2026-08-07T00:00:00.000Z", label: "08/07 08时", total: 3, series: [
          { scene: "default", requests: 2, error_requests: 1 },
          { scene: "background", requests: 1, error_requests: 0 }
        ]
      },
      { key: "2026-08-07T01:00:00.000Z", label: "08/07 09时", total: 0, series: [] }
    ]).trim().split("\n");
    expect(lines).toEqual([
      "period,total,error_requests,default,long_context,background,web_search,thinking,image",
      "2026-08-07T00:00:00.000Z,3,1,2,0,1,0,0,0",
      "2026-08-07T01:00:00.000Z,0,0,0,0,0,0,0,0"
    ]);
  });

  it("carries hourly and daily trend percentiles into grouped points", () => {
    const percentiles = {
      duration_p50_ms: 1_200, duration_p95_ms: 2_000,
      first_token_p50_ms: 300, first_token_p95_ms: 600,
      post_first_token_p50_ms: 800, post_first_token_p95_ms: 1_400
    };
    const stats = snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 2, average_duration_ms: 1_500 }), ...percentiles },
      { bucket_start: "2026-08-07T01:00:00.000Z", ...metric({ requests: 1, average_duration_ms: 300 }) }
    ]);
    const hourly = groupTrend(stats, "hour");
    expect(hourly.map((point) => [
      point.key, point.duration_p50_ms, point.duration_p95_ms, point.first_token_p50_ms,
      point.first_token_p95_ms, point.post_first_token_p50_ms, point.post_first_token_p95_ms
    ])).toEqual([
      ["2026-08-07T00:00:00.000Z", 1_200, 2_000, 300, 600, 800, 1_400],
      ["2026-08-07T01:00:00.000Z", null, null, null, null, null, null],
      ["2026-08-07T02:00:00.000Z", null, null, null, null, null, null]
    ]);
    const withCalendar = {
      ...stats,
      daily_trend: [
        { date: "2026-08-07", ...metric({ requests: 3, average_duration_ms: 1_100 }), ...percentiles },
        { date: "2026-08-08", ...metric({ requests: 0 }) }
      ]
    };
    const daily = groupTrend(withCalendar, "day");
    expect(daily.map((point) => [point.key, point.duration_p50_ms, point.duration_p95_ms])).toEqual([
      ["2026-08-07", 1_200, 2_000],
      ["2026-08-08", null, null]
    ]);
    // Folding hourly buckets into days without daily_trend cannot derive exact percentiles.
    const folded = groupTrend({ range: stats.range, trend: stats.trend }, "day");
    expect(folded.map((point) => [point.key, point.duration_p50_ms, point.duration_p95_ms])).toEqual([
      ["2026-08-07", null, null]
    ]);
  });

  it("plots P50 and P95 duration trends with matching legends, labels and readout", () => {
    const stats = snapshot([
      {
        bucket_start: "2026-08-07T00:00:00.000Z",
        ...metric({
          requests: 2,
          average_duration_ms: 1_500, average_first_token_ms: 400, average_post_first_token_ms: 900
        }),
        duration_p50_ms: 1_200, duration_p95_ms: 2_000,
        first_token_p50_ms: 300, first_token_p95_ms: 600,
        post_first_token_p50_ms: 800, post_first_token_p95_ms: 1_400
      }
    ]);
    const points = groupTrend(stats, "hour");
    const p50 = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points, metric: "average_duration_ms", stat: "p50" }));
    expect(p50).toContain('aria-label="总耗时、首响应与首响应后 P50 趋势"');
    expect(p50).toContain("总耗时 P50");
    expect(p50).toContain("首响应 P50");
    expect(p50).toContain("首响应后 P50");
    expect(p50).toContain("P50 1.20s");
    expect(p50).toContain("首响应 P50 300ms");
    expect(p50).toContain("首响应后 P50 800ms");
    expect(p50).not.toContain("平均总耗时");
    expect(p50).not.toContain("1.50s");
    const p95 = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points, metric: "average_duration_ms", stat: "p95" }));
    expect(p95).toContain('aria-label="总耗时、首响应与首响应后 P95 趋势"');
    expect(p95).toContain("总耗时 P95");
    expect(p95).toContain("P95 2.00s");
    expect(p95).toContain("首响应 P95 600ms");
    expect(p95).toContain("首响应后 P95 1.40s");
    // A percentile without samples renders the empty state instead of average lines.
    const averagesOnly = groupTrend(snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 1, average_duration_ms: 800 }) }
    ]), "hour");
    const empty = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points: averagesOnly, metric: "average_duration_ms", stat: "p95" }));
    expect(empty).toContain("当前区间暂无数据");
    expect(empty).not.toContain("analytics-chart-line");
  });

  it("plots generation speed trends with average, P50 and P95 statistics", () => {
    const stats = snapshot([
      {
        bucket_start: "2026-08-07T00:00:00.000Z",
        ...metric({ requests: 2, average_generation_tps: 120 }),
        duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null,
        generation_p50_tps: 100, generation_p95_tps: 250
      },
      {
        bucket_start: "2026-08-07T01:00:00.000Z",
        ...metric({ requests: 1, average_generation_tps: 60 }),
        duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null,
        generation_p50_tps: 50, generation_p95_tps: 80
      }
    ]);
    const points = groupTrend(stats, "hour");
    const average = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points, metric: "average_generation_tps" }));
    expect(average).toContain('aria-label="平均生成速度趋势"');
    expect(average).toContain("平均生成速度");
    expect(average).toContain("120.0 tok/s");
    expect(average).toContain("60.0 tok/s");
    expect(average).toContain('aria-label="生成速度趋势时段"');
    const p50 = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points, metric: "average_generation_tps", stat: "p50" }));
    expect(p50).toContain('aria-label="生成速度 P50 趋势"');
    expect(p50).toContain("生成速度 P50");
    expect(p50).toContain("P50 100.0 tok/s");
    expect(p50).toContain("P50 50.0 tok/s");
    const p95 = renderToStaticMarkup(createElement(AnalyticsTrendChart, { points, metric: "average_generation_tps", stat: "p95" }));
    expect(p95).toContain('aria-label="生成速度 P95 趋势"');
    expect(p95).toContain("生成速度 P95");
    expect(p95).toContain("P95 250.0 tok/s");
    expect(p95).toContain("P95 80.0 tok/s");
    const noSamples = renderToStaticMarkup(createElement(AnalyticsTrendChart, {
      points: groupTrend(snapshot([
        { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 1 }) }
      ]), "hour"),
      metric: "average_generation_tps",
      stat: "p50"
    }));
    expect(noSamples).toContain("当前区间暂无数据");
    expect(noSamples).not.toContain("analytics-chart-line");
  });

  it("renders the generation speed histogram with bucket labels, summary and empty state", () => {
    const buckets = [
      { min_tps: 0, max_tps: 10, requests: 0, error_requests: 0 },
      { min_tps: 10, max_tps: 30, requests: 1, error_requests: 0 },
      { min_tps: 30, max_tps: 60, requests: 2, error_requests: 1 },
      { min_tps: 60, max_tps: 120, requests: 3, error_requests: 0 },
      { min_tps: 120, max_tps: 240, requests: 1, error_requests: 0 },
      { min_tps: 240, max_tps: null, requests: 1, error_requests: 0 }
    ];
    const summary = { generation_p50_tps: 80, generation_p95_tps: 250, average_generation_tps: 107.857 };
    const markup = renderToStaticMarkup(createElement(AnalyticsSpeedHistogram, { buckets, summary }));
    expect(markup).toContain('aria-label="生成速度分布：P50 80.0 tok/s，P95 250.0 tok/s，峰值 60–120 tok/s 3 请求，共 8 请求，1 错误"');
    expect(markup).toContain("&lt; 10");
    expect(markup).toContain("10–30");
    expect(markup).toContain("≥ 240");
    expect(markup).toContain("P50 80.0 tok/s · P95 250.0 tok/s · 平均 107.9 tok/s · 错误以砖红色叠在柱底 · 8 条含生成速度样本 · 单位 tok/s");
    expect(markup).toContain("analytics-speed-histogram");
    expect(markup).toContain("生成速度 30–60 tok/s：2 请求，1 错误");
    expect(markup.match(/analytics-hour-error/g)).toHaveLength(1);
    const empty = renderToStaticMarkup(createElement(AnalyticsSpeedHistogram, { buckets: [], summary }));
    expect(empty).toContain("暂无生成速度分布数据");
  });

  it("ranks models by average generation speed with P50 / P95 meta and an empty state", () => {
    const rows = [
      { model: "gpt-a", requests: 4, average_generation_tps: 100, generation_p50_tps: 80, generation_p95_tps: 250, generation_samples: 3 },
      { model: "claude-b", requests: 3, average_generation_tps: 250, generation_p50_tps: 200, generation_p95_tps: 300, generation_samples: 2 },
      { model: null, requests: 1, average_generation_tps: null, generation_p50_tps: null, generation_p95_tps: null, generation_samples: 0 }
    ];
    const onOpenModel = vi.fn();
    const markup = renderToStaticMarkup(createElement(AnalyticsModelSpeed, { rows, onOpenModel }));
    expect(markup).toContain("analytics-model-speed");
    expect(markup).not.toContain("未识别模型");
    expect(markup.indexOf("claude-b")).toBeGreaterThan(-1);
    expect(markup.indexOf("claude-b")).toBeLessThan(markup.indexOf("gpt-a"));
    expect(markup).toContain("250.0 tok/s");
    expect(markup).toContain("--analytics-share:100%");
    expect(markup).toContain("--analytics-share:40%");
    expect(markup).toContain("P50 200.0 tok/s · P95 300.0 tok/s · 样本 2 · 请求 3");
    expect(markup).toContain("P50 80.0 tok/s · P95 250.0 tok/s · 样本 3 · 请求 4");
    expect(markup).toContain('aria-label="查看 claude-b 的请求日志"');
    const plain = renderToStaticMarkup(createElement(AnalyticsModelSpeed, { rows }));
    expect(plain).not.toContain("analytics-drilldown");
    const empty = renderToStaticMarkup(createElement(AnalyticsModelSpeed, { rows: [rows[2]] }));
    expect(empty).toContain("所选范围暂无带生成速度样本的模型");
  });

  it("renders slowest generation requests with the generation rate as the primary value", () => {
    const rows = [
      {
        request_id: "g-3", time: "2026-08-07T00:02:00.000Z", status: 200, route: "primary" as const,
        endpoint: "/v1/responses", response_model: "alpha", duration_ms: 1_000, first_token_ms: null, is_error: false, generation_tps: 100
      },
      {
        request_id: "g-2", time: "2026-08-07T00:01:00.000Z", status: 200, route: "claude" as const,
        endpoint: "/v1/messages", response_model: null, duration_ms: 500, first_token_ms: 100, is_error: false, generation_tps: 200
      }
    ];
    const onOpenLog = vi.fn();
    const markup = renderToStaticMarkup(createElement(AnalyticsSlowestRequests, { rows, metric: "generation", onOpenLog }));
    expect(markup).toContain("100.0 tok/s");
    expect(markup).toContain("200.0 tok/s");
    expect(markup).toContain("总耗时 1.00s");
    expect(markup).toContain("总耗时 500ms · 首响应 100ms");
    expect(markup).toContain("未识别模型");
    expect(markup).toContain('aria-label="在日志中打开请求 g-3"');
    const empty = renderToStaticMarkup(createElement(AnalyticsSlowestRequests, { rows: [], metric: "generation" }));
    expect(empty).toContain("所选范围暂无带生成速度样本的请求");
  });

  it("keeps existing statistics visible and announces a refresh", () => {
    const stats = vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: snapshot([]), preset: null, loading: true, error: null, refresh: vi.fn() });
    const markup = renderToStaticMarkup(createElement(AnalyticsDashboardPage, pageProps));
    expect(stats).toHaveBeenCalledWith("24h", { includeOverview: true, transitionUpdates: true, snapshot: undefined, compare: "previous", route: undefined });
    expect(markup).toContain("正在更新，当前显示上次统计");
    expect(markup).toMatch(/analytics-refresh[^>]*disabled/);
    expect(markup).toContain('aria-busy="true"');
  });

  it("shows the actual sample time and states the real refresh cadence", () => {
    // The label has to match what the page actually does. It read "手动刷新"
    // while nothing drove a refetch, so the rolling 今日 and RPM numbers froze
    // on a page left open; the pages now poll every minute while visible, and
    // the copy says so. "自动" must stay qualified by the cadence — an unqualified
    // claim would overstate it the same way "手动" understated it before.
    const stats = snapshot([]);
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });
    for (const page of [createElement(AnalyticsDashboardPage, pageProps), createElement(UsageAnalyticsPage, pageProps)]) {
      const markup = renderToStaticMarkup(page);
      expect(markup).toContain("采样于");
      expect(markup).toContain(stats.generated_at);
      expect(markup).toContain("每分钟自动刷新");
      expect(markup).not.toContain("实时");
    }
  });

  it("labels retained data as stale after a failed refresh", () => {
    const markup = renderToStaticMarkup(createElement(AnalyticsRefreshStatus, {
      loading: false,
      error: "synthetic failure",
      generatedAt: "2026-08-07T03:00:00.000Z"
    }));
    expect(markup).toContain("更新失败，保留上次统计");
    expect(markup).toContain("2026-08-07T03:00:00.000Z");
    expect(markup).not.toContain("统计已更新");
  });

  it("combines all seven usage metrics while preserving exact token components", () => {
    const stats = snapshot([]);
    stats.summary.total_tokens = 1_900_000;
    stats.summary.input_tokens = 1_800_000;
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });
    const markup = renderToStaticMarkup(createElement(UsageAnalyticsPage, pageProps));
    const primary = markup.match(/<section class="usage-metric-grid"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
    expect(primary.match(/<article /g)).toHaveLength(7);
    expect(primary).toContain('title="1,900,000"');
    expect(primary).toContain('title="1,800,000"');
    for (const label of ["总 Token", "缓存率", "请求", "总输入", "输出", "缓存读取", "缓存创建"]) expect(primary).toContain(label);
    expect(markup).not.toContain("usage-token-metrics");
    expect(markup).not.toContain("<details");
    expect(markup).not.toContain("<summary");
  });

  it("renders rolling operational metrics independently from range averages", () => {
    const stats = snapshot([]);
    stats.summary.average_rpm = 99;
    stats.summary.average_tpm = 999_999;
    stats.summary.average_duration_ms = 180;
    stats.summary.average_first_token_ms = 60;
    stats.summary.duration_p50_ms = 120;
    stats.summary.duration_p95_ms = 900;
    stats.summary.first_token_p50_ms = 40;
    stats.summary.first_token_p95_ms = 200;
    stats.summary.post_first_token_p50_ms = 90;
    stats.summary.post_first_token_p95_ms = 300;
    stats.summary.average_post_first_token_ms = 140;
    stats.summary.generation_p50_tps = 45.5;
    stats.summary.generation_p95_tps = 60;
    stats.summary.average_generation_tps = 50;
    stats.summary.duration_samples = 2;
    stats.summary.first_token_samples = 2;
    stats.summary.post_first_token_samples = 2;
    stats.summary.generation_samples = 2;
    stats.overview = {
      recent: {
        one_minute: metric({ requests: 3, total_tokens: 21_200 }),
        five_minutes: {
          ...metric({
            input_tokens: 100,
            cache_read_tokens: 50,
            total_tokens: 92_000,
            average_duration_ms: 220,
            average_first_token_ms: 40
          }),
          duration_p50_ms: 200,
          duration_p95_ms: 500,
          first_token_p50_ms: 30,
          first_token_p95_ms: 80,
          post_first_token_p50_ms: 50,
          post_first_token_p95_ms: 90,
          generation_p50_tps: 30.5,
          generation_p95_tps: 50,
          average_post_first_token_ms: 70,
          average_generation_tps: 40.5,
          duration_samples: 3,
          first_token_samples: 3,
          post_first_token_samples: 3,
          generation_samples: 3,
          average_rpm: 2.4,
          average_tpm: 18_400
        }
      },
      today: {
        from: "2026-08-07T00:00:00.000Z",
        to: stats.generated_at,
        summary: metric()
      },
      retained: { summary: metric() }
    };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({
      data: stats,
      preset: null,
      error: null,
      loading: false,
      refresh: vi.fn()
    });

    const markup = renderToStaticMarkup(createElement(AnalyticsDashboardPage, pageProps));

    expect(markup).toContain("aria-label=\"历史统计范围\"");
    expect(markup).toContain("近 5 分钟 RPM");
    expect(markup).toContain("2.40 RPM");
    expect(markup).toContain("近 5 分钟 18.4K TPM");
    expect(markup).toContain("近 1 分钟 3.00 RPM");
    expect(markup).toContain("21.2K TPM");
    expect(markup).toContain("近 5 分钟缓存命中");
    expect(markup).toContain("50.0%");
    expect(markup).toContain("近 5 分钟首响应 P50 / P95");
    expect(markup).toContain("首个响应数据块，非首个生成 Token");
    expect(markup).toContain("近 5 分钟总耗时 P50 / P95");
    expect(markup).not.toContain("99.00 RPM");
    const latency = markup.match(/<section class="analytics-metric-section analytics-latency-metrics"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
    expect(latency.match(/<article /g)).toHaveLength(8);
    expect(latency).toContain("近 5 分钟与所选范围 · P50 / P95、平均值与上期变化");
    expect(latency).toContain("30ms / 80ms");
    expect(latency).toContain("200ms / 500ms");
    expect(latency).toContain("50ms / 90ms");
    expect(latency).toContain("平均 40ms");
    expect(latency).toContain("平均 70ms");
    expect(latency).toContain("近 5 分钟首响应后 P50 / P95");
    expect(latency).toContain("近 5 分钟生成速度 P50 / P95");
    expect(latency).toContain("30.5 tok/s / 50.0 tok/s");
    expect(latency).toContain("样本 3 · 平均 40.5 tok/s · 首个输出至终态");
    expect(latency).toContain("24 小时生成速度 P50 / P95");
    expect(latency).toContain("45.5 tok/s / 60.0 tok/s");
    expect(latency).toContain("样本 2 · 平均 50.0 tok/s · 首个输出至终态");
    expect(latency).toContain("24 小时首响应 P50 / P95");
    expect(latency).toContain("24 小时总耗时 P50 / P95");
    expect(latency).toContain("24 小时首响应后 P50 / P95");
    expect(latency).toContain("40ms / 200ms");
    expect(latency).toContain("120ms / 900ms");
    expect(latency).toContain("90ms / 300ms");
    expect(latency).toContain("平均 60ms");
    expect(latency).toContain("平均 180ms");
    expect(latency).toContain("平均 140ms");
    expect(latency).toContain("样本 3 · 平均 40ms · 首个响应数据块，非首个生成 Token");
    expect(latency).toContain("样本 2 · 平均 60ms · 首个响应数据块，非首个生成 Token");
    expect(latency).toContain("样本 2 · 平均 180ms");
    expect(latency).toContain("样本 2 · 平均 140ms · 总耗时 − 首响应");
    expect(latency).toContain("总耗时 − 首响应");
    expect(latency).toContain('<h3 id="analytics-latency-heading">响应耗时与生成速度</h3>');
    expect(markup.slice(0, markup.indexOf('<section class="analytics-metric-section analytics-latency-metrics"')).match(/<article /g)).toHaveLength(5);
    expect(markup).toContain("24 小时错误");
    expect(markup).not.toContain("<details");
    expect(markup).not.toContain("<summary");
  });

  it("applies a custom calendar range with day or hour granularity from its span", () => {
    const stats = snapshot([]);
    stats.summary.requests = 5;
    const spy = vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });
    const base = {
      preset: "24h" as const,
      sourceDimension: "platform" as const,
      sourceMeasure: "requests" as const,
      modelMeasure: "requests" as const,
      latencyTrend: "average" as const,
      speedTrend: "average" as const,
      modelSort: { key: "requests" as const, direction: "descending" as const },
      modelPathSort: { key: "requests" as const, direction: "descending" as const },
      endpointSort: { key: "requests" as const, direction: "descending" as const },
      routeFilter: "all" as const
    };
    const options = { includeOverview: true, transitionUpdates: true, snapshot: undefined, compare: "previous", route: undefined };

    const defaults = renderToStaticMarkup(createElement(AnalyticsDashboardPage, pageProps));
    expect(spy).toHaveBeenLastCalledWith("24h", options);
    expect(defaults).toContain("自定义日期");
    expect(defaults).not.toContain("usage-date-trigger is-active");

    const week = renderToStaticMarkup(createElement(AnalyticsDashboardPage, {
      ...pageProps,
      preferences: { ...base, customRange: { from: "2026-12-01", to: "2026-12-07" } }
    }));
    expect(spy).toHaveBeenLastCalledWith(dateInputsToRange("2026-12-01", "2026-12-07"), options);
    expect(week).toContain("历史范围 · 12/01–12/07");
    expect(week).toContain("12/01–12/07请求");
    expect(week).toContain("12/01–12/07首响应后 P50 / P95");
    expect(week).toContain("按天 · 总耗时 / 首响应 / 首响应后");
    expect(week).toContain("2026/12/01 - 12/07");
    expect(week).toContain('class="usage-date-trigger is-active"');
    const presetGroup = week.match(/aria-label="历史统计范围"[^>]*>(.*?)<\/div>/)?.[1] ?? "";
    expect(presetGroup.match(/aria-pressed="true"/g)).toBeNull();
    expect(presetGroup.match(/aria-pressed="false"/g)).toHaveLength(3);

    const singleDay = renderToStaticMarkup(createElement(AnalyticsDashboardPage, {
      ...pageProps,
      preferences: { ...base, customRange: { from: "2026-12-07", to: "2026-12-07" } }
    }));
    expect(spy).toHaveBeenLastCalledWith(dateInputsToRange("2026-12-07", "2026-12-07"), options);
    expect(singleDay).toContain("历史范围 · 12/07");
    expect(singleDay).toContain("按小时 · 总耗时 / 首响应 / 首响应后");
  });

  it("offers average, P50 and P95 on the duration trend panel", () => {
    const stats = snapshot([]);
    stats.summary.requests = 3;
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });
    const base = {
      preset: "24h" as const,
      sourceDimension: "platform" as const,
      sourceMeasure: "requests" as const,
      modelMeasure: "requests" as const,
      customRange: null,
      speedTrend: "average" as const,
      modelSort: { key: "requests" as const, direction: "descending" as const },
      modelPathSort: { key: "requests" as const, direction: "descending" as const },
      endpointSort: { key: "requests" as const, direction: "descending" as const },
      routeFilter: "all" as const
    };
    const markup = renderToStaticMarkup(createElement(AnalyticsDashboardPage, {
      ...pageProps,
      preferences: { ...base, latencyTrend: "p95" }
    }));
    expect(markup).toContain('aria-label="耗时趋势统计"');
    expect(markup).toContain("按小时 · 总耗时 / 首响应 / 首响应后");
    const group = markup.match(/aria-label="耗时趋势统计"[^>]*>(.*?)<\/div>/)?.[1] ?? "";
    expect(group).toContain('class="is-active" aria-pressed="true">P95</button>');
    expect(group).toContain('aria-pressed="false">平均</button>');
    expect(group).toContain('aria-pressed="false">P50</button>');
  });

  it("offers average, P50 and P95 on the generation speed trend panel", () => {
    const stats = snapshot([
      {
        bucket_start: "2026-08-07T00:00:00.000Z",
        ...metric({ requests: 2, average_generation_tps: 120 }),
        duration_p50_ms: null, duration_p95_ms: null, first_token_p50_ms: null, first_token_p95_ms: null,
        post_first_token_p50_ms: null, post_first_token_p95_ms: null,
        generation_p50_tps: 100, generation_p95_tps: 250
      }
    ]);
    stats.summary.requests = 3;
    stats.summary.generation_p50_tps = 100;
    stats.summary.generation_p95_tps = 250;
    stats.summary.average_generation_tps = 120;
    stats.summary.generation_samples = 2;
    stats.generation_tps_histogram = [
      { min_tps: 0, max_tps: 10, requests: 0, error_requests: 0 },
      { min_tps: 10, max_tps: 30, requests: 0, error_requests: 0 },
      { min_tps: 30, max_tps: 60, requests: 0, error_requests: 0 },
      { min_tps: 60, max_tps: 120, requests: 1, error_requests: 0 },
      { min_tps: 120, max_tps: 240, requests: 1, error_requests: 0 },
      { min_tps: 240, max_tps: null, requests: 0, error_requests: 0 }
    ];
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });
    const base = {
      preset: "24h" as const,
      sourceDimension: "platform" as const,
      sourceMeasure: "requests" as const,
      modelMeasure: "requests" as const,
      customRange: null,
      latencyTrend: "average" as const,
      speedTrend: "average" as const,
      modelSort: { key: "requests" as const, direction: "descending" as const },
      modelPathSort: { key: "requests" as const, direction: "descending" as const },
      endpointSort: { key: "requests" as const, direction: "descending" as const },
      routeFilter: "all" as const
    };
    const markup = renderToStaticMarkup(createElement(AnalyticsDashboardPage, {
      ...pageProps,
      preferences: { ...base, speedTrend: "p95" }
    }));
    expect(markup).toContain('aria-label="生成速度趋势统计"');
    expect(markup).toContain("按小时 · 平均 / P50 / P95（tok/s）");
    const group = markup.match(/aria-label="生成速度趋势统计"[^>]*>(.*?)<\/div>/)?.[1] ?? "";
    expect(group).toContain('class="is-active" aria-pressed="true">P95</button>');
    expect(group).toContain('aria-pressed="false">平均</button>');
    expect(group).toContain('aria-pressed="false">P50</button>');
    expect(markup).toContain('aria-label="生成速度 P95 趋势"');
    expect(markup).toContain("生成速度分布");
    expect(markup).toContain('aria-label="生成速度分布：P50 100.0 tok/s，P95 250.0 tok/s，峰值 60–120 tok/s 1 请求，共 2 请求，0 错误"');
  });

  it("compares range latency percentiles with the previous period", () => {
    const stats = snapshot([]);
    stats.summary = {
      ...stats.summary,
      requests: 4,
      average_duration_ms: 180,
      average_first_token_ms: 60,
      average_post_first_token_ms: 140,
      duration_p50_ms: 120,
      duration_p95_ms: 900,
      first_token_p50_ms: 40,
      first_token_p95_ms: 200,
      post_first_token_p50_ms: 90,
      post_first_token_p95_ms: 300,
      generation_p50_tps: 40,
      generation_p95_tps: 80
    };
    stats.previous = {
      from: "2026-08-06T21:00:00.000Z",
      to: "2026-08-07T00:00:00.000Z",
      summary: {
        ...stats.summary,
        duration_p50_ms: 100,
        duration_p95_ms: 1_200,
        first_token_p50_ms: 50,
        first_token_p95_ms: 200,
        post_first_token_p50_ms: 0,
        post_first_token_p95_ms: null,
        generation_p50_tps: 32,
        generation_p95_tps: 100
      }
    };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });

    const markup = renderToStaticMarkup(createElement(AnalyticsDashboardPage, pageProps));
    const latency = markup.match(/<section class="analytics-metric-section analytics-latency-metrics"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
    expect(latency).toContain("较上一周期 P50 -20.0% · P95 持平");
    expect(latency).toContain("较上一周期 P50 +20.0% · P95 -25.0%");
    expect(latency).toContain("较上一周期 P50 +25.0% · P95 -20.0%");
    expect(latency).toContain("40.0 tok/s / 80.0 tok/s");
    // The post-first-token baseline is zero and its P95 is missing: no delta line is drawn.
    expect(latency.match(/较上一周期/g)).toHaveLength(3);

    stats.previous = null;
    const withoutPrevious = renderToStaticMarkup(createElement(AnalyticsDashboardPage, pageProps));
    expect(withoutPrevious).not.toContain("较上一周期");
  });

  it.each([true, false])("blocks export of a different date range while preserving its labeled sample (loading=%s)", (loading) => {
    const stats = snapshot([]);
    stats.range = dateInputsToRange("2026-08-01", "2026-08-07");
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading, error: loading ? null : "fixture failed", refresh: vi.fn() });
    const markup = renderToStaticMarkup(createElement(UsageAnalyticsPage, { ...pageProps,
      preferences: { from: "2026-08-08", to: "2026-08-14", granularity: "day", endpointMeasure: "requests", modelSort: { key: "requests", direction: "descending" }, routeFilter: "all" }
    }));
    expect(markup).toMatch(/<button[^>]*disabled[^>]*>导出 CSV<\/button>/);
    expect(markup).toContain("当前显示 2026-08-01 — 2026-08-07 的上次统计");
  });

  it("allows exporting the current date range during a background refresh", () => {
    const stats = snapshot([]);
    stats.range = dateInputsToRange("2026-08-01", "2026-08-07");
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: true, error: null, refresh: vi.fn() });
    const markup = renderToStaticMarkup(createElement(UsageAnalyticsPage, { ...pageProps,
      preferences: { from: "2026-08-01", to: "2026-08-07", granularity: "day", endpointMeasure: "requests", modelSort: { key: "requests", direction: "descending" }, routeFilter: "all" }
    }));
    expect(markup).toMatch(/<button(?:(?!disabled)[^>])*>导出 CSV<\/button>/);
    expect(markup).not.toContain("usage-range-notice");
  });

  it.each([false, true])("uses one actionable empty state without removing metrics (retained=%s)", (retained) => {
    const stats = snapshot([]);
    if (retained) stats.retained_range = { oldest_at: "2026-07-01T00:00:00.000Z", newest_at: "2026-07-02T00:00:00.000Z" };
    vi.spyOn(analyticsData, "useLogStats").mockReturnValue({ data: stats, preset: null, loading: false, error: null, refresh: vi.fn() });
    for (const page of [createElement(AnalyticsDashboardPage, pageProps), createElement(UsageAnalyticsPage, pageProps)]) {
      const markup = renderToStaticMarkup(page);
      expect(markup.match(/class="analytics-empty-state"/g)).toHaveLength(1);
      expect(markup).toContain(retained ? "当前范围没有请求" : "暂无保留日志");
      expect(markup).toContain(retained ? "查看日志" : "检查路由配置");
      expect(markup).not.toContain("analytics-chart-empty");
      expect(markup).not.toContain("<table");
      expect(markup).toContain("analytics-metric-grid");
    }
  });

  it("treats date inputs as inclusive local calendar days with a 31-day limit", () => {
    const range = dateInputsToRange("2026-08-01", "2026-08-31");
    expect(range).toHaveProperty("calendar_tz", Intl.DateTimeFormat().resolvedOptions().timeZone);
    const from = new Date(range.from);
    const to = new Date(range.to);

    expect([from.getFullYear(), from.getMonth(), from.getDate()]).toEqual([2026, 7, 1]);
    expect([to.getFullYear(), to.getMonth(), to.getDate()]).toEqual([2026, 8, 1]);
    expect(() => dateInputsToRange("2026-08-02", "2026-08-01")).toThrow(
      "开始日期不能晚于结束日期。"
    );
    expect(() => dateInputsToRange("2026-08-01", "2026-09-01")).toThrow(
      "日期范围最多为 31 天。"
    );
  });

  it("uses local calendar boundaries for multi-day dashboard presets", () => {
    const now = new Date(2026, 7, 7, 15, 30, 0);
    const range = rangeForPreset("7d", now.getTime());
    const from = new Date(range.from);

    expect([from.getFullYear(), from.getMonth(), from.getDate(), from.getHours()]).toEqual([
      2026,
      7,
      1,
      0
    ]);
    expect(range.to).toBe(now.toISOString());
    expect(range.calendar_tz).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("fills missing hours and exports the visible usage rows", () => {
    const stats = snapshot([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 2, total_tokens: 20 }) },
      { bucket_start: "2026-08-07T02:00:00.000Z", ...metric({ requests: 1, total_tokens: 7 }) }
    ]);
    const points = groupTrend(stats, "hour");

    expect(points.map((point) => [point.key, point.requests, point.total_tokens])).toEqual([
      ["2026-08-07T00:00:00.000Z", 2, 20],
      ["2026-08-07T01:00:00.000Z", 0, 0],
      ["2026-08-07T02:00:00.000Z", 1, 7]
    ]);
    expect(usageCsv(points)).toContain("period,requests,normal_requests,error_requests");
    expect(usageCsv(points)).toContain("2026-08-07T01:00:00.000Z,0,0,0");
  });

  it("exports model latency, model path and hour profile CSV with raw values and escaped fields", () => {
    const latency = modelLatencyCsv([
      {
        model: "gpt-a", requests: 3, error_requests: 1, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: 1200, average_first_token_ms: 300, average_post_first_token_ms: 900, average_generation_tps: 80.5,
        duration_p50_ms: 1000, duration_p95_ms: 2500, first_token_p50_ms: 250, first_token_p95_ms: 500,
        post_first_token_p50_ms: 800, post_first_token_p95_ms: 2000,
        generation_p50_tps: 75, generation_p95_tps: 120,
        duration_samples: 3, first_token_samples: 2, post_first_token_samples: 2, generation_samples: 2
      },
      {
        model: null, requests: 1, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null
      }
    ]);
    expect(latency.startsWith("﻿")).toBe(true);
    const latencyLines = latency.trim().split("\n");
    expect(latencyLines[0]).toBe("model,requests,error_requests,average_duration_ms,average_first_token_ms,average_post_first_token_ms,duration_samples,first_token_samples,post_first_token_samples,duration_p50_ms,duration_p95_ms,first_token_p50_ms,first_token_p95_ms,post_first_token_p50_ms,post_first_token_p95_ms,average_generation_tps,generation_samples,generation_p50_tps,generation_p95_tps");
    expect(latencyLines[1]).toBe("gpt-a,3,1,1200,300,900,3,2,2,1000,2500,250,500,800,2000,80.5,2,75,120");
    expect(latencyLines[2].split(",")).toEqual(["未识别模型", "1", "0", "", "", "", "0", "0", "0", "", "", "", "", "", "", "", "0", "", ""]);

    const path = modelPathCsv([{
      host: "api.example.test", source_model: "gpt-a,quoted", target_model: null, response_model: "gpt-a \"mini\"",
      ...metric({ requests: 2, error_requests: 0, input_tokens: 100, cache_read_tokens: 50, total_tokens: 40, average_duration_ms: 1200 })
    }]);
    const pathLines = path.trim().split("\n");
    expect(pathLines[0]).toBe("host,source_model,target_model,response_model,requests,error_requests,cache_hit_rate,input_tokens,cache_read_tokens,total_tokens,average_duration_ms");
    expect(pathLines[1]).toBe("api.example.test,\"gpt-a,quoted\",,\"gpt-a \"\"mini\"\"\",2,0,50.0%,100,50,40,1200");

    const hours = hourProfileCsv(hourlyProfile([
      { bucket_start: "2026-08-07T00:00:00.000Z", ...metric({ requests: 2, error_requests: 1, total_tokens: 30 }) }
    ]));
    const hourLines = hours.trim().split("\n");
    expect(hourLines).toHaveLength(25);
    expect(hourLines[0]).toBe("hour,requests,error_requests,total_tokens");
    const localHour = new Date("2026-08-07T00:00:00.000Z").getHours();
    expect(hourLines).toContain(`${localHour},2,1,30`);
    expect(hourLines.filter((line) => line.endsWith(",0,0,0"))).toHaveLength(23);
  });

  it("exports usage model CSV with token composition and escaped models", () => {
    const csv = usageModelCsv([
      {
        model: "gpt-a,quoted", requests: 3, error_requests: 1, usage_observed_requests: 3,
        input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, cache_creation_tokens: 5,
        reasoning_tokens: 3, total_tokens: 125,
        average_duration_ms: 1200, average_first_token_ms: 300, average_post_first_token_ms: 900, average_generation_tps: 42.5
      },
      {
        model: null, requests: 1, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
        reasoning_tokens: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null, average_generation_tps: null
      }
    ]);
    expect(csv.startsWith("﻿")).toBe(true);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("model,requests,error_requests,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,cache_hit_rate,total_tokens,average_duration_ms,average_generation_tps");
    expect(lines[1]).toBe("\"gpt-a,quoted\",3,1,100,20,40,5,40.0%,125,1200,42.5");
    expect(lines[2]).toBe("未识别模型,1,0,0,0,0,0,-,0,,");
  });

  it("exports endpoint latency CSV with raw values, samples and escaped endpoints", () => {
    const csv = endpointLatencyCsv([
      {
        endpoint: "/v1/responses", requests: 3, error_requests: 1, total_tokens: 0,
        average_duration_ms: 1200, average_first_token_ms: 300, average_post_first_token_ms: 900,
        duration_p50_ms: 1000, duration_p95_ms: 2500, first_token_p50_ms: 250, first_token_p95_ms: 500,
        post_first_token_p50_ms: 800, post_first_token_p95_ms: 2000,
        duration_samples: 3, first_token_samples: 2, post_first_token_samples: 2
      },
      {
        endpoint: "/v1/messages,quoted", requests: 1, error_requests: 0, total_tokens: 0,
        average_duration_ms: null, average_first_token_ms: null, average_post_first_token_ms: null
      }
    ]);
    expect(csv.startsWith("﻿")).toBe(true);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("endpoint,requests,error_requests,average_duration_ms,average_first_token_ms,average_post_first_token_ms,duration_samples,first_token_samples,post_first_token_samples,duration_p50_ms,duration_p95_ms,first_token_p50_ms,first_token_p95_ms,post_first_token_p50_ms,post_first_token_p95_ms");
    expect(lines[1]).toBe("/v1/responses,3,1,1200,300,900,3,2,2,1000,2500,250,500,800,2000");
    expect(lines[2]).toBe("\"/v1/messages,quoted\",1,0,,,,0,0,0,,,,,,");
  });

  it("exports distribution, profile and search-recovery CSV rows", () => {
    const distribution = distributionCsv("endpoint", [
      distributionRow("/v1/responses", metric({ requests: 3, error_requests: 1, total_tokens: 120, average_duration_ms: 450 })),
      distributionRow("/v1/messages,quoted", metric({ requests: 1 }))
    ]);
    expect(distribution.startsWith("﻿")).toBe(true);
    const lines = distribution.trim().split("\n");
    expect(lines[0]).toBe("endpoint,requests,error_requests,total_tokens,average_duration_ms");
    expect(lines[1]).toBe("/v1/responses,3,1,120,450");
    expect(lines[2]).toBe("\"/v1/messages,quoted\",1,0,0,");

    const profiles = profileDistributionCsv([
      {
        profile_id: "codex-a", profile_name: "Codex A", requests: 2, error_requests: 1, usage_observed_requests: 2,
        input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
        total_tokens: 15, average_duration_ms: 200, average_generation_tps: null
      },
      {
        profile_id: null, profile_name: null, requests: 1, error_requests: 0, usage_observed_requests: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
        total_tokens: 0, average_duration_ms: null, average_generation_tps: null
      }
    ]);
    const profileLines = profiles.trim().split("\n");
    expect(profileLines[0]).toBe("profile_id,profile_name,requests,error_requests,total_tokens,average_duration_ms");
    expect(profileLines[1]).toBe("codex-a,Codex A,2,1,15,200");
    expect(profileLines[2]).toBe(",,1,0,0,");

    const recovery = searchRecoveryCsv({
      requests: 4, success_requests: 3, failed_requests: 1, running_requests: 0, searches: 5,
      reasons: [
        { reason: "native_error", requests: 3, failed_requests: 1, searches: 4 },
        { reason: "unsupported", requests: 1, failed_requests: 0, searches: 1 }
      ],
      providers: [{ provider: "mysearch", requests: 3 }, { provider: "tavily", requests: 1 }]
    });
    const recoveryLines = recovery.trim().split("\n");
    expect(recoveryLines[0]).toBe("row_type,key,requests,success_requests,failed_requests,running_requests,searches");
    expect(recoveryLines[1]).toBe("summary,,4,3,1,0,5");
    expect(recoveryLines[2]).toBe("reason,native_error,3,,1,,4");
    expect(recoveryLines[3]).toBe("reason,unsupported,1,,0,,1");
    expect(recoveryLines[4]).toBe("provider,mysearch,3,,,,");
    expect(recoveryLines[5]).toBe("provider,tavily,1,,,,");
  });

  it("formats a month of occupied and empty hours with the current browser timezone on each pass", () => {
    const range = { from: "2026-10-15T00:00:00.000Z", to: "2026-11-15T00:00:00.000Z" };
    const stats = { range, trend: [{ bucket_start: range.from, ...metric({ requests: 1 }) }] };
    const NativeFormat = Intl.DateTimeFormat;
    let browserZone = "Asia/Kathmandu";
    const formats = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) {
      return new NativeFormat(locale, { timeZone: browserZone, ...options });
    });
    for (const zone of ["Asia/Kathmandu", "America/New_York"]) {
      browserZone = zone;
      formats.mockClear();
      const hours = groupTrend(stats, "hour");
      expect(formats).toHaveBeenCalledTimes(1);
      expect(hours).toHaveLength(744);
      const expected = new NativeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", timeZone: zone });
      expect(hours.map(hour => hour.label)).toEqual(hours.map(hour => expected.format(new Date(hour.key))));
    }
  });
});

function snapshot(trend: LogStatsSnapshot["trend"]): LogStatsSnapshot {
  const summary: LogStatsSummary = {
    ...metric(),
    duration_p50_ms: null,
    duration_p95_ms: null,
    first_token_p50_ms: null,
    first_token_p95_ms: null,
    post_first_token_p50_ms: null,
    post_first_token_p95_ms: null,
    generation_p50_tps: null,
    generation_p95_tps: null,
    duration_samples: 0,
    first_token_samples: 0,
    post_first_token_samples: 0,
    generation_samples: 0,
    average_rpm: 0,
    average_tpm: 0
  };
  return {
    generated_at: "2026-08-07T03:00:00.000Z",
    range: {
      from: "2026-08-07T00:00:00.000Z",
      to: "2026-08-07T03:00:00.000Z"
    },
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

function metric(overrides: Partial<LogStatsMetric> = {}): LogStatsMetric {
  return {
    requests: 0,
    normal_requests: 0,
    error_requests: 0,
    usage_observed_requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
    average_duration_ms: null,
    average_first_token_ms: null,
    average_post_first_token_ms: null,
    average_generation_tps: null,
    ...overrides
  };
}
