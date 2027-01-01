import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import type { RequestLogEntry, RequestLogPage } from "../src/shared/types.js";
import { fetchPendingLogPage, fetchMoreLogPage } from "../src/ui/hooks/useLogFeed.js";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { LogSampleGroups } from "../src/ui/logs/LogSampleGroups.js";
import { LogSamplesPage } from "../src/ui/logs/LogSamplesPage.js";
import { DashboardRecentRequests } from "../src/ui/dashboard/DashboardRecentRequests.js";
import { useNarrowViewport } from "../src/ui/logs/useNarrowViewport.js";
import {
  ALL_HOSTS_FILTER,
  mergeLiveLogPage,
  mergeSnapshotLogPage,
  replayLiveLogEvents
} from "../src/ui/logs/log-utils.js";
import {
  isCurrentLogPageRequest,
  isCurrentLogRequest,
  logPageQueryKey,
  logQueryForView,
  isUnfilteredQuery
} from "../src/ui/logs/log-feed-query.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({
  useNarrowViewport: vi.fn(() => false),
  useMediaQuery: vi.fn(() => false)
}));

describe("log request generations", () => {
  it("keeps drilldown preferences out of global views and distinguishes all from unknown models", () => {
    const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "", limit: 200 };
    const range = { from: "2026-09-29T00:00:00.000Z", to: "2026-09-30T00:00:00.000Z" };
    const query = { ...base, drilldown: { ...range, model: null } };
    expect(logQueryForView(query, false)).toEqual(base);
    expect(logQueryForView(query, true)).toBe(query);
    expect(isUnfilteredQuery(query)).toBe(false);
    expect(logPageQueryKey(query)).not.toBe(logPageQueryKey({ ...base, drilldown: range }));
    expect(logPageQueryKey(query)).not.toBe(logPageQueryKey({ ...base, drilldown: { ...range, model: "exact" } }));
    expect(isCurrentLogPageRequest(1, 1, query, base)).toBe(false);
  });

  it("uses an unfiltered scope outside Logs without clearing saved filters", () => {
    const filters = { route: "compact" as const, status: "error" as const, host: "other.example", search: "missing", limit: 100 };
    const global = logQueryForView(filters, false);
    expect(global).toEqual({ route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", limit: 100 });
    expect(isUnfilteredQuery(global)).toBe(true);
    expect(isUnfilteredQuery(filters)).toBe(false);
    expect(logQueryForView(filters, true)).toBe(filters);
    expect(filters.search).toBe("missing");
  });
  it("rejects stale pagination responses after the applied query changes", () => {
    expect(isCurrentLogRequest(1, 2, 4, 5)).toBe(false);
    expect(isCurrentLogRequest(2, 2, 4, 5)).toBe(false);
    expect(isCurrentLogRequest(2, 2, 5, 5)).toBe(true);
  });

  it("uses every applied filter in the page query key", () => {
    const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "", limit: 200 };
    expect(logPageQueryKey(base)).not.toBe(logPageQueryKey({ ...base, route: "compact" }));
    expect(logPageQueryKey(base)).not.toBe(logPageQueryKey({ ...base, host: "other.example" }));
    expect(logPageQueryKey(base)).not.toBe(logPageQueryKey({ ...base, search: "gpt-5" }));
    expect(logPageQueryKey(base)).not.toBe(logPageQueryKey({ ...base, endpoint: "/v1/responses" }));
    expect(logPageQueryKey(base)).not.toBe(logPageQueryKey({ ...base, statusCode: 502 }));
    expect(logPageQueryKey(base)).not.toBe(logPageQueryKey({ ...base, errorSummary: "upstream failed" }));
    expect(isUnfilteredQuery({ ...base, endpoint: "/v1/responses" })).toBe(false);
    expect(isUnfilteredQuery({ ...base, statusCode: 502 })).toBe(false);
    expect(isUnfilteredQuery({ ...base, errorSummary: "upstream failed" })).toBe(false);
  });

  it("rejects responses whose query no longer matches the applied page", () => {
    const previous = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "", limit: 200 };
    const current = { ...previous, route: "compact" as const };

    expect(isCurrentLogPageRequest(3, 3, previous, current)).toBe(false);
    expect(isCurrentLogPageRequest(3, 3, current, current, 7, 7)).toBe(true);
    expect(isCurrentLogPageRequest(3, 3, current, current, 6, 7)).toBe(false);
  });
});

describe("live log page updates", () => {
  it("carries exact model and time into loads, pagination and interleaved replay", async () => {
    const drilldown = { from: "2026-09-29T00:00:00.000Z", to: "2026-09-30T00:00:00.000Z", calendar_tz: "America/New_York", model: "exact + %_" };
    const pending: Parameters<typeof fetchPendingLogPage>[0] = {
      controller: new AbortController(),
      generation: 1, query: { route: "all", status: "all", host: "selected.invalid", search: "", limit: 2, drilldown },
      liveEvents: [], snapshot: null
    };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const params = new URL(String(url), "http://localhost").searchParams;
      expect(params.get("model")).toBe(drilldown.model);
      expect(params.get("from")).toBe(drilldown.from);
      expect(params.get("to")).toBe(drilldown.to);
      expect(params.get("calendar_tz")).toBe(drilldown.calendar_tz);
      expect(params.get("host")).toBe("selected.invalid");
      pending.liveEvents.push(...[
        requestLog("included", { time: drilldown.from, response_model: drilldown.model, upstream_host: "selected.invalid" }),
        requestLog("outside", { time: drilldown.to, response_model: drilldown.model, upstream_host: "selected.invalid" })
      ].map((entry) => ({ operation: "insert" as const, entry })));
      return new Response(JSON.stringify(emptyPage(2)));
    });
    try {
      const page = await fetchPendingLogPage(pending, () => true);
      expect(page.logs.map((entry) => entry.request_id)).toEqual(["included"]);
      pending.liveEvents = [];
      const more = await fetchMoreLogPage(pending, page, () => true);
      expect(more.logs.map((entry) => entry.request_id)).toEqual(["included"]);
      expect(String(fetcher.mock.calls[1][0])).toContain("offset=1");
    } finally { fetcher.mockRestore(); }
  });
  it.each([false, true])("preserves a continuous window when an insert crosses pagination (already counted=%s)", async (alreadyCounted) => {
    const row = (id: number) => requestLog(String(id), { sequence: id });
    const baseline = { ...emptyPage(2), logs: [row(4), row(3)], latest_sequence: 4, next_before_sequence: 3,
      total: 4, all_total: 4, has_more: true };
    const pending: Parameters<typeof fetchPendingLogPage>[0] = {
      controller: new AbortController(),
      generation: 1, query: { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", limit: 2 },
      liveEvents: [], snapshot: null
    };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async url => {
      expect(new URL(String(url), "http://fixture.invalid").searchParams.get("before_sequence")).toBe("3");
      pending.liveEvents.push({ operation: "insert", entry: row(5) });
      return new Response(JSON.stringify({ ...baseline, offset: 0, next_before_sequence: 1, has_more: false, logs: [row(2), row(1)],
        latest_sequence: alreadyCounted ? 5 : 4, total: alreadyCounted ? 5 : 4, all_total: alreadyCounted ? 5 : 4 }));
    });
    try {
      const result = await fetchMoreLogPage(pending, baseline, () => true);
      expect(result.logs.map((entry) => entry.request_id)).toEqual(["5", "4", "3", "2"]);
      expect(result).toMatchObject({ total: 5, all_total: 5, has_more: true, limit: 2, offset: 0, next_before_sequence: 2 });
    } finally { fetcher.mockRestore(); }
  });

  it("keeps the exhausted older tail across a head snapshot and nonmatching SSE inserts", () => {
    const row = (sequence: number) => requestLog(String(sequence), { sequence });
    const history = { ...emptyPage(2), logs: [row(4), row(3), row(2), row(1)],
      latest_sequence: 5, total: 5, all_total: 5, next_before_sequence: 1, has_more: false };
    const head = { ...history, logs: [row(5), row(4)], latest_sequence: 5, total: 5, all_total: 5,
      next_before_sequence: 4, has_more: true };
    const merged = mergeSnapshotLogPage(history, head);
    expect(merged).toMatchObject({ next_before_sequence: 1, has_more: false, total: 5 });
    expect(mergeLiveLogPage(merged, row(6), { route: "all", status: "all", host: "other.invalid", search: "" }))
      .toMatchObject({ next_before_sequence: 1, has_more: false, total: 5, all_total: 6 });
    const disjoint = { ...head, logs: [row(8), row(7)], latest_sequence: 8, total: 8, all_total: 8, next_before_sequence: 7 };
    expect(mergeSnapshotLogPage(history, disjoint)).toEqual(disjoint);
  });

  it("does not double-count an invisible insert already in a filtered snapshot", () => {
    const page = { ...emptyPage(2), latest_sequence: 2, logs: [requestLog("primary", { sequence: 1 })],
      total: 1, all_total: 2, counts: { all: 2, primary: 1, compact: 1, claude: 0 } };
    const result = replayLiveLogEvents(page,
      [{ operation: "insert", entry: requestLog("compact", { route: "compact", sequence: 2 }) }],
      { route: "primary", status: "all", host: ALL_HOSTS_FILTER, search: "" });
    expect(result.all_total).toBe(2);
    expect(result.counts.compact).toBe(1);
  });

  it("restarts from a contiguous first page when rows are deleted during pagination", async () => {
    const baseline = { ...emptyPage(2), logs: [requestLog("4"), requestLog("3")], total: 4, has_more: true };
    const remaining = { ...emptyPage(2), logs: [requestLog("4")], total: 1, all_total: 1 };
    const pending: Parameters<typeof fetchPendingLogPage>[0] = {
      controller: new AbortController(),
      generation: 1, query: { route: "primary", status: "all", host: ALL_HOSTS_FILTER, search: "", limit: 2 },
      liveEvents: [], snapshot: null
    };
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        pending.snapshot = remaining;
        return new Response(JSON.stringify({ ...baseline, offset: 2, logs: [requestLog("2"), requestLog("1")] }));
      })
      .mockImplementationOnce(async () => {
        pending.liveEvents.push({ operation: "update", entry: requestLog("4", { capture_status: "present" }) });
        return new Response(JSON.stringify(remaining));
      });
    try {
      const result = await fetchMoreLogPage(pending, baseline, () => true);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(String(fetcher.mock.calls[1][0])).toContain("offset=0");
      expect(result.logs.map((entry) => entry.request_id)).toEqual(["4"]);
      expect(result.logs[0].capture_status).toBe("present");
      expect(result).toMatchObject({ total: 1, all_total: 1, has_more: false });
    } finally { fetcher.mockRestore(); }
  });

  it.each([false, true])("re-queries an interleaved snapshot without mixing page windows (newer snapshot=%s)", async (newerSnapshot) => {
    const oldPage = { ...emptyPage(2), logs: [requestLog("3"), requestLog("2")], total: 3, all_total: 3, has_more: true };
    const newPage = { ...oldPage, logs: [requestLog("4"), requestLog("3")], total: 4, all_total: 4 };
    const pending: Parameters<typeof fetchPendingLogPage>[0] = {
      controller: new AbortController(),
      generation: 1,
      query: { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", limit: 2 },
      liveEvents: [], snapshot: null
    };
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        pending.snapshot = newerSnapshot ? newPage : oldPage;
        pending.liveEvents.push({ operation: "insert", entry: requestLog("4") });
        return new Response(JSON.stringify(newerSnapshot ? oldPage : newPage));
      })
      .mockImplementationOnce(async () => {
        pending.liveEvents.push({ operation: "update", entry: requestLog("4", { capture_status: "present" }) });
        return new Response(JSON.stringify(newPage));
      });
    try {
      const result = await fetchPendingLogPage(pending, () => true);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(result.logs.map((entry) => entry.request_id)).toEqual(["4", "3"]);
      expect(result.logs[0].capture_status).toBe("present");
      expect(result).toMatchObject({ total: 4, all_total: 4, has_more: true, offset: 0 });
    } finally {
      fetcher.mockRestore();
    }
  });

  it("does not re-query a pending load that lost its generation", async () => {
    const pending: Parameters<typeof fetchPendingLogPage>[0] = {
      controller: new AbortController(),
      generation: 1, query: { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", limit: 2 },
      liveEvents: [], snapshot: null
    };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      pending.snapshot = emptyPage(2);
      return new Response(JSON.stringify(emptyPage(2)));
    });
    try {
      await fetchPendingLogPage(pending, () => false);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      fetcher.mockRestore();
    }
  });

  it("does not increment filtered counts for capture lifecycle updates", () => {
    const initial = emptyPage(2);
    const pending = requestLog("capture-update", {
      route: "compact",
      capture_status: "pending"
    });
    const afterInsert = mergeLiveLogPage(
      initial,
      pending,
      { route: "primary", status: "all", host: ALL_HOSTS_FILTER, search: "" },
      "insert"
    );
    const afterUpdate = mergeLiveLogPage(
      afterInsert,
      { ...pending, capture_status: "present" },
      { route: "primary", status: "all", host: ALL_HOSTS_FILTER, search: "" },
      "update"
    );

    expect(afterUpdate.logs).toEqual([]);
    expect(afterUpdate.all_total).toBe(1);
    expect(afterUpdate.counts).toEqual({
      all: 1,
      primary: 0,
      compact: 1,
      claude: 0
    });
    expect(afterUpdate.provider_counts).toEqual({
      all: 1,
      openai: 1,
      claude: 0
    });
  });

  it("keeps live inserts within the already loaded window", () => {
    const first = requestLog("request-2");
    const second = requestLog("request-1");
    const initial: RequestLogPage = {
      ...emptyPage(2),
      logs: [first, second],
      total: 10,
      all_total: 10,
      has_more: true,
      counts: { all: 10, primary: 10, compact: 0, claude: 0 },
      provider_counts: { all: 10, openai: 10, claude: 0 },
      status_counts: { all: 10, normal: 10, error: 0 },
      host_counts: [{ host: "upstream.example", total: 10, primary: 10, compact: 0, claude: 0 }]
    };

    const updated = mergeLiveLogPage(
      initial,
      requestLog("request-3"),
      { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "" },
      "insert"
    );

    expect(updated.logs.map((entry) => entry.request_id)).toEqual([
      "request-3",
      "request-2"
    ]);
    expect(updated.logs).toHaveLength(2);
    expect(updated.total).toBe(11);
    expect(updated.has_more).toBe(true);
  });

  it("replays live events that arrive while the first page is loading", () => {
    const existing = requestLog("request-existing", { capture_status: "pending" });
    const initial: RequestLogPage = {
      ...emptyPage(2),
      logs: [existing],
      total: 1,
      all_total: 1,
      counts: { all: 1, primary: 1, compact: 0, claude: 0 },
      provider_counts: { all: 1, openai: 1, claude: 0 },
      status_counts: { all: 1, normal: 1, error: 0 },
      host_counts: [{ host: "upstream.example", total: 1, primary: 1, compact: 0, claude: 0 }]
    };

    const replayed = replayLiveLogEvents(
      initial,
      [
        { operation: "insert", entry: requestLog("request-live") },
        { operation: "update", entry: { ...existing, capture_status: "present" } }
      ],
      { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "" }
    );

    expect(replayed.logs.map((entry) => entry.request_id)).toEqual([
      "request-live",
      "request-existing"
    ]);
    expect(replayed.logs[1].capture_status).toBe("present");
    expect(replayed.total).toBe(2);
  });
});

describe("LogsPage loaded rows", () => {
  it.each([false, true])("exposes sample groups and diagnostic values without expanding anything (stale=%s)", (stale) => {
    const markup = renderToStaticMarkup(<LogSampleGroups stale={stale} logs={[
      requestLog("latest-failure", { status: 502 }), requestLog("previous-success")
    ]} />);
    expect(markup).not.toContain("<details");
    expect(markup).toContain("分组明细");
    expect(markup).toContain(`${stale ? "上次结果" : "当前筛选"} · 已加载 2 条 · 1 个分组 · 非全库`);
    expect(markup).toContain("<dt>调用</dt><dd>2</dd>");
    expect(markup).toContain('<dt>失败</dt><dd class="is-err">1</dd>');
    expect(markup).toContain("<dt>成功率</dt><dd>50.0%</dd>");
    expect(markup).toContain('aria-label="最近 2 次，从旧到新：成功、失败"');
    expect(markup).toContain('aria-label="样本分组明细"');
    expect(markup).not.toContain("is-scrollable");
    expect(markup).toContain("同名凭据无法区分");
    expect(markup).toContain("不代表上游健康状态");
  });

  it("keeps only the samples entry on the request page", () => {
    const markup = renderLogsPage([requestLog("request")]);
    expect(markup).toMatch(/<button[^>]*>样本概览<\/button>/);
    expect(markup).not.toContain("log-sample-groups");
    expect(markup).toContain('data-log-id="request"');
  });

  it.each(["response-model", null, undefined])("shows the inherited scope on the separate samples page (model=%s)", (model) => {
    const markup = renderSamplesPage([requestLog("sample")], {
      drilldown: { from: "2026-09-24T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z", model },
      routeFilter: "primary", statusFilter: "error", hostFilter: "example.invalid", searchFilter: "needle"
    });
    expect(markup).toContain("<h2>样本概览</h2>");
    expect(markup).toContain("返回请求日志");
    expect(markup).toContain("本地时间 · 含起点，不含终点");
    expect(markup).toContain("错误 · 上游：example.invalid · 搜索：needle");
    expect(markup).toContain("已加载 1 条 · 1 个分组 · 非全库");
    if (model === undefined) expect(markup).not.toContain("响应模型：");
    else expect(markup).toContain(`响应模型：${model ?? "未识别模型"}（精确）`);
  });

  it("labels calendar-day drilldowns as inclusive local days on the samples page", () => {
    const markup = renderSamplesPage([requestLog("sample")], {
      drilldown: {
        from: new Date(2026, 8, 24).toISOString(),
        to: new Date(2026, 9, 1).toISOString(),
        calendar_tz: "Asia/Shanghai"
      }
    });
    expect(markup).toContain("开始时间：2026-09-24 → 2026-09-30（本地日历日 · 含首尾）");
  });

  it("keeps stale samples with retry and disables further pagination", () => {
    const markup = renderSamplesPage([requestLog("previous")], {
      hasStaleLogs: true, hasMoreLogs: true, error: "Synthetic sample failure"
    });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Synthetic sample failure");
    expect(markup).toContain("重试日志");
    expect(markup).toContain("上次结果 · 已加载 1 条");
    expect(markup).toMatch(/<button[^>]+disabled=""[^>]*>加载更早日志/);
  });

  it.each([
    [{ isLoadingLogs: true }, "正在加载样本..."],
    [{ error: "Synthetic sample failure" }, "尚无可显示的样本"],
    [{}, "暂无请求样本"]
  ])("distinguishes samples loading, failure and empty results (%j)", (state, expected) => {
    const markup = renderSamplesPage([], state);
    expect(markup).toContain(expected);
    expect(markup).not.toContain("log-sample-groups");
  });

  it.each([false, true])("shows exact drilldown values as controls outside collapsed filters (narrow=%s)", (narrow) => {
    for (const model of ["cline-pass/deepseek-v4.1-flash", null, undefined]) {
      vi.mocked(useNarrowViewport).mockReturnValueOnce(narrow);
      const markup = renderLogsPage([], {
        drilldown: { from: "2026-09-24T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z", model }
      });
      const controls = markup.slice(markup.indexOf('aria-label="统计下钻筛选"'), markup.indexOf('<details'));
      expect(controls).toContain(`aria-label="响应模型：${model === undefined ? "全部响应模型" : model ?? "未识别模型"}"`);
      expect(controls).toContain('aria-label="开始时间范围：');
      expect(controls).toContain("含起点，不含终点");
      expect(markup).not.toContain("log-drilldown-context");
      expect(markup).toContain('aria-label="搜索日志" value=""');
      if (model !== undefined) expect(markup).toContain(`响应模型：${model ?? "未识别模型"} · 已限定时间`);
    }
  });

  it.each([false, true])("uses the dashboard's CSS breakpoint with one mounted view (narrow=%s)", (narrow) => {
    vi.mocked(useNarrowViewport).mockReturnValueOnce(narrow);
    const markup = renderToStaticMarkup(<DashboardRecentRequests logs={[requestLog("recent")]} totalCount={250} listen="127.0.0.1:0" />);
    expect(markup).toContain("查看日志 · 共保留 250 条");
    expect(useNarrowViewport).toHaveBeenLastCalledWith("(max-width: 760px)");
    expect(markup.includes("dashboard-request-table")).toBe(!narrow);
    expect(markup.includes("dashboard-request-list")).toBe(narrow);
  });

  it.each(["all", "error"] as const)("keeps failed refresh context visible and blocks stale pagination (status=%s)", (statusFilter) => {
    const markup = renderLogsPage([requestLog("previous-result")], {
      statusFilter, hasStaleLogs: true, hasMoreLogs: true, error: "Synthetic refresh failure"
    });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("当前结果尚未更新，下面保留上次成功加载的结果。");
    expect(markup).toContain("上次结果 · ");
    expect(markup).toContain("重试日志");
    expect(markup).toMatch(/<button[^>]+disabled=""[^>]*>加载更早日志/);
    expect(markup).toContain('data-log-id="previous-result"');
  });

  it("does not present a failed empty query as a successful no-results search", () => {
    const markup = renderLogsPage([], { statusFilter: "error", hasStaleLogs: true, error: "Synthetic query failure" });
    expect(markup).toContain("尚无可显示的日志");
    expect(markup).not.toContain("当前筛选条件下无记录");
    expect(markup).toContain("重试日志");
  });

  it.each([false, true])("announces loading without clearing old results when narrow=%s", (narrow) => {
    vi.mocked(useNarrowViewport).mockReturnValueOnce(narrow);
    const markup = renderLogsPage([requestLog("previous-result")], { isLoadingLogs: true, hasStaleLogs: true });
    expect(markup).toContain("更新中 · ");
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('data-log-id="previous-result"');
  });

  it.each([false, true])("keeps secondary filters collapsed behind 更多筛选 when narrow=%s", (narrow) => {
    vi.mocked(useNarrowViewport).mockReturnValueOnce(narrow);
    const markup = renderLogsPage([]);
    expect(markup).not.toContain('class="logs-filter-options" open=""');
    expect(markup).toContain("更多筛选");
    expect(markup).toContain("通道 / 状态 / 上游");
    expect(markup).toContain('aria-label="搜索日志"');
    expect(markup).toContain("只看错误");
    expect(markup).toContain("logs-primary-filters");
  });

  it("shows the active advanced-filter count in the 更多筛选 summary and groups the panel", () => {
    const markup = renderLogsPage([], {
      profileIdFilter: "codex-a", sceneFilter: "background", minDurationMs: 5000, routeFilter: "claude"
    });
    expect(markup).toContain('class="logs-filter-count">3<');
    expect(markup).toContain("档案：codex-a");
    expect(markup).toContain("Claude 场景：后台任务");
    expect(markup).toContain("耗时 ≥ 5.00s");
    expect(markup).toContain("通道与状态筛选");
    expect(markup).toContain(">来源</h4>");
    expect(markup).toContain(">结果</h4>");
    expect(markup).toContain(">耗时与速度</h4>");
  });

  it.each([false, true])("mounts only the visible log tree when narrow=%s", (narrow) => {
    vi.mocked(useNarrowViewport).mockReturnValueOnce(narrow);
    const markup = renderLogsPage([requestLog("viewport-row")]);
    expect(markup.includes('class="log-table log-table-full "')).toBe(!narrow);
    expect(markup.includes('class="logs-mobile-list"')).toBe(narrow);
    expect(markup.match(/data-log-id="viewport-row"/g)).toHaveLength(1);
  });

  it("keeps the empty table shell mounted for the first live-row animation", () => {
    const markup = renderLogsPage([]);

    expect(markup).toContain("暂无请求记录");
    expect(markup).toContain('class="log-table log-table-full " hidden=""');
  });

  it("renders every loaded row instead of hiding rows after the first 100", () => {
    const logs = Array.from({ length: 120 }, (_, index) =>
      requestLog(`request-${String(index).padStart(3, "0")}`)
    );
    const markup = renderLogsPage(logs);

    expect(markup).toContain("显示 120 / 共 120 条");
    expect(markup.match(/class="log-row is-clickable/g)).toHaveLength(120);
  });
  it("shows a host total that agrees with the hosts listed under it", () => {
    // allLogCount is the whole-database row count, while the host rows come from
    // the filtered host facet. Using it for "全部上游" made the dropdown claim
    // more rows than the hosts beneath it add up to.
    const markup = renderToStaticMarkup(
      <LogsPage
        logs={[]}
        logCounts={{ all: 100, primary: 0, compact: 0, claude: 100 }}
        providerCounts={{ all: 100, openai: 0, claude: 100 }}
        statusCounts={{ all: 100, normal: 100, error: 0 }}
        totalLogCount={100}
        allLogCount={1000}
        hostOptions={[
          { host: "api.anthropic.com", total: 60, primary: 0, compact: 0, claude: 60 },
          { host: "relay.example", total: 40, primary: 0, compact: 0, claude: 40 }
        ]}
        hasMoreLogs={false}
        isLoadingLogs={false}
        isLoadingMoreLogs={false}
        hasStaleLogs={false}
        routeFilter="claude"
        statusFilter="all"
        hostFilter={ALL_HOSTS_FILTER}
        searchFilter=""
        onDrilldownChange={() => undefined}
        onRouteFilterChange={() => undefined}
        onStatusFilterChange={() => undefined}
        onHostFilterChange={() => undefined}
        onSearchFilterChange={() => undefined}
        onLoadMore={() => undefined}
        onRetryLogs={() => undefined}
        onOpenSamples={() => undefined}
        error={null}
      />
    );
    const hostSection = markup.slice(markup.indexOf("全部上游"));
    const shownTotal = /全部上游[\s\S]{0,200}?>(\d+)</.exec(hostSection)?.[1];

    expect(shownTotal).toBe("100");
    expect(markup).toContain("已存储 1000 条");
  });
});

function renderLogsPage(logs: RequestLogEntry[], overrides: Partial<ComponentProps<typeof LogsPage>> = {}): string {
  const total = logs.length;
  return renderToStaticMarkup(
    <LogsPage
      logs={logs}
      logCounts={{ all: total, primary: total, compact: 0, claude: 0 }}
      providerCounts={{ all: total, openai: total, claude: 0 }}
      statusCounts={{ all: total, normal: total, error: 0 }}
      totalLogCount={total}
      allLogCount={total}
      hostOptions={total === 0 ? [] : [
        { host: "upstream.example", total, primary: total, compact: 0, claude: 0 }
      ]}
      hasMoreLogs={false}
      isLoadingLogs={false}
      isLoadingMoreLogs={false}
      hasStaleLogs={false}
      routeFilter="all"
      statusFilter="all"
      hostFilter={ALL_HOSTS_FILTER}
      searchFilter=""
      onDrilldownChange={() => undefined}
      onRouteFilterChange={() => undefined}
      onStatusFilterChange={() => undefined}
      onHostFilterChange={() => undefined}
      onSearchFilterChange={() => undefined}
      onLoadMore={() => undefined}
      onRetryLogs={() => undefined}
      onOpenSamples={() => undefined}
      error={null}
      {...overrides}
    />
  );
}

function renderSamplesPage(logs: RequestLogEntry[], overrides: Partial<ComponentProps<typeof LogSamplesPage>> = {}): string {
  return renderToStaticMarkup(<LogSamplesPage
    logs={logs} totalLogCount={logs.length} hasMoreLogs={false} isLoadingLogs={false}
    isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
    routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
    onBack={() => undefined} onRetryLogs={() => undefined} onLoadMore={() => undefined}
    {...overrides}
  />);
}

function emptyPage(limit: number): RequestLogPage {
  return {
    logs: [],
    limit,
    offset: 0,
    total: 0,
    all_total: 0,
    has_more: false,
    counts: { all: 0, primary: 0, compact: 0, claude: 0 },
    provider_counts: { all: 0, openai: 0, claude: 0 },
    status_counts: { all: 0, normal: 0, error: 0 },
    host_counts: []
  };
}

function requestLog(
  requestId: string,
  overrides: Partial<RequestLogEntry> = {}
): RequestLogEntry {
  return {
    time: "2026-07-15T00:00:00.000Z",
    completed_at: "2026-07-15T00:00:01.000Z",
    route: "primary",
    method: "POST",
    path: "/v1/responses",
    endpoint: "/responses",
    request_type: "stream",
    reasoning_effort: null,
    request_summary: null,
    incoming_request_body: null,
    upstream_request_body: null,
    upstream_response_body: null,
    client_response_body: null,
    body_status: "none",
    compact_response_normalized: false,
    compact_response_normalize_reason: null,
    compact_response_synthetic_source: null,
    source_model: "gpt-test",
    target_model: "gpt-test",
    response_model: "gpt-test",
    status: 200,
    duration_ms: 1,
    first_token_ms: null,
    input_tokens: null,
    output_tokens: null,
    cached_input_tokens: null,
    cached_output_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
    reasoning_tokens: null,
    additive_cached_input_tokens: false,
    additive_cached_output_tokens: false,
    total_tokens: null,
    upstream_host: "upstream.example",
    user_agent: null,
    key_name: null,
    request_id: requestId,
    error_summary: null,
    capture_path: null,
    capture_status: "none",
    ...overrides
  };
}
