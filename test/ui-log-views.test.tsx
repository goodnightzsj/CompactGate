// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import {
  createLogSavedView,
  LOG_VIEW_NAME_MAX,
  LOG_VIEWS_STORAGE_KEY,
  parseLogViews,
  readLogViews,
  writeLogViews
} from "../src/ui/logs/log-views.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  delete (navigator as { clipboard?: unknown }).clipboard;
});

function log(id: string, overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: id, sequence: 5, time: "2026-12-28T00:00:00Z", completed_at: "2026-12-28T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "gpt-src",
    target_model: "gpt-a", response_model: "gpt-a", response_model_source: "upstream", status: 200, duration_ms: 10,
    first_token_ms: 5, input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

function logsProps(logs: RequestLogEntry[], overrides: Partial<ComponentProps<typeof LogsPage>> = {}): ComponentProps<typeof LogsPage> {
  return {
    logs, logCounts: { all: logs.length, primary: logs.length, compact: 0, claude: 0 },
    providerCounts: { all: logs.length, openai: logs.length, claude: 0 },
    statusCounts: { all: logs.length, normal: logs.length, error: 0 },
    totalLogCount: logs.length, allLogCount: logs.length, hostOptions: [],
    hasMoreLogs: false, isLoadingLogs: false, isLoadingMoreLogs: false, hasStaleLogs: false,
    routeFilter: "all", statusFilter: "all", hostFilter: ALL_HOSTS_FILTER, searchFilter: "", error: null,
    onDrilldownChange: noop, onRouteFilterChange: noop, onStatusFilterChange: noop, onHostFilterChange: noop,
    onSearchFilterChange: noop, onLoadMore: noop, onRetryLogs: noop, onOpenSamples: noop,
    ...overrides
  };
}

function stubEnv() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
}

describe("saved log views", () => {
  it("sanitizes stored views through the filter vocabulary", () => {
    const views = parseLogViews(JSON.stringify([
      {
        id: "v1",
        name: "  错误 + 慢请求  ",
        filters: {
          route: "claude", status: "error", host: "api.example", search: "timeout",
          responseModel: null, keyName: "primary-a", outcome: "timeout", endpoint: "/v1/responses", statusCode: 502, errorSummary: "upstream failed",
          minDurationMs: 5000, maxDurationMs: 300, minFirstTokenMs: 3000, maxFirstTokenMs: 500,
          minPostFirstTokenMs: 3000, maxPostFirstTokenMs: 500, minGenerationTps: 30, maxGenerationTps: 120,
          searchRecovery: "native_error",
          drilldown: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z", calendar_tz: "Asia/Shanghai", model: "gpt-a" }
        }
      },
      { id: "v2", name: "坏数据", filters: { route: "bogus", status: "weird", host: 42, search: 7, minDurationMs: 0, maxDurationMs: 0, minFirstTokenMs: 0, maxFirstTokenMs: -1, minPostFirstTokenMs: 0, maxPostFirstTokenMs: -1, minGenerationTps: 0, maxGenerationTps: -1, outcome: "exploded", endpoint: 42, statusCode: 99, errorSummary: 42, searchRecovery: "exploded", drilldown: { from: "x" } } },
      { id: "", name: "无 ID", filters: {} },
      "not-an-object",
      { id: "v3", name: "x".repeat(60), filters: { minDurationMs: 1.5, maxDurationMs: 1.5, minFirstTokenMs: 1.5, maxFirstTokenMs: 1.5, minPostFirstTokenMs: 1.5, maxPostFirstTokenMs: 1.5, minGenerationTps: 1.5, maxGenerationTps: 1.5, outcome: 7, endpoint: "", statusCode: 600, errorSummary: "   ", searchRecovery: 7 } }
    ]));
    expect(views).toHaveLength(3);
    expect(views[0]).toEqual({
      id: "v1",
      name: "错误 + 慢请求",
      filters: {
        route: "claude", status: "error", host: "api.example", search: "timeout",
        responseModel: null, keyName: "primary-a", outcome: "timeout", endpoint: "/v1/responses", statusCode: 502, errorSummary: "upstream failed",
        minDurationMs: 5000, maxDurationMs: 300, minFirstTokenMs: 3000, maxFirstTokenMs: 500,
        minPostFirstTokenMs: 3000, maxPostFirstTokenMs: 500, minGenerationTps: 30, maxGenerationTps: 120,
        searchRecovery: "native_error",
        drilldown: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z", calendar_tz: "Asia/Shanghai", model: "gpt-a" }
      }
    });
    expect(views[1].filters).toEqual({ route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "" });
    expect(views[2].name).toHaveLength(LOG_VIEW_NAME_MAX);
    expect(views[2].filters.minDurationMs).toBeUndefined();
    expect(views[2].filters.maxDurationMs).toBeUndefined();
    expect(views[2].filters.minFirstTokenMs).toBeUndefined();
    expect(views[2].filters.maxFirstTokenMs).toBeUndefined();
    expect(views[2].filters.minPostFirstTokenMs).toBeUndefined();
    expect(views[2].filters.maxPostFirstTokenMs).toBeUndefined();
    expect(views[2].filters.minGenerationTps).toBeUndefined();
    expect(views[2].filters.maxGenerationTps).toBeUndefined();
    expect(views[2].filters.outcome).toBeUndefined();
    expect(views[2].filters.endpoint).toBeUndefined();
    expect(views[2].filters.statusCode).toBeUndefined();
    expect(views[2].filters.errorSummary).toBeUndefined();
    expect(views[2].filters.searchRecovery).toBeUndefined();
    expect(views[1].filters.searchRecovery).toBeUndefined();
    expect(parseLogViews("not json")).toEqual([]);
    expect(parseLogViews(JSON.stringify({ views: [] }))).toEqual([]);
  });

  it("reads and writes views, reporting storage failures", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); }
    };
    expect(readLogViews(storage)).toEqual([]);
    const view = createLogSavedView("慢请求", {
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", minDurationMs: 5000
    }, 1234);
    expect(writeLogViews([view], storage)).toBe(true);
    expect(readLogViews(storage)).toEqual([view]);
    const failing = {
      getItem: () => null,
      setItem: () => { throw new Error("quota"); }
    };
    expect(writeLogViews([view], failing)).toBe(false);
    expect(readLogViews({ getItem: () => { throw new Error("denied"); }, setItem: () => undefined })).toEqual([]);
  });

  it("saves, applies and removes a filter view from the logs page", async () => {
    stubEnv();
    const setters = {
      onRouteFilterChange: vi.fn(),
      onStatusFilterChange: vi.fn(),
      onHostFilterChange: vi.fn(),
      onSearchFilterChange: vi.fn(),
      onResponseModelFilterChange: vi.fn(),
      onKeyNameFilterChange: vi.fn(),
      onOutcomeFilterChange: vi.fn(),
      onEndpointFilterChange: vi.fn(),
      onStatusCodeFilterChange: vi.fn(),
      onErrorSummaryFilterChange: vi.fn(),
      onMinDurationMsChange: vi.fn(),
      onMaxDurationMsChange: vi.fn(),
      onSearchRecoveryFilterChange: vi.fn(),
      onDrilldownChange: vi.fn()
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1")], {
        routeFilter: "claude", statusFilter: "error", searchFilter: "timeout", outcomeFilter: "timeout", endpointFilter: "/v1/responses", statusCodeFilter: 502, errorSummaryFilter: "upstream failed", minDurationMs: 5000, maxDurationMs: 300, searchRecoveryFilter: "failed",
        ...setters
      })} />); });
      const save = container.querySelector<HTMLButtonElement>(".logs-saved-view-save")!;
      expect(save.disabled).toBe(false);
      await act(async () => { save.click(); });
      const input = container.querySelector<HTMLInputElement>(".logs-saved-view-input")!;
      expect(document.activeElement).toBe(input);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "Claude 错误慢请求");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        container.querySelector<HTMLFormElement>(".logs-saved-view-form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      const apply = container.querySelector<HTMLButtonElement>(".logs-saved-view-apply")!;
      expect(apply.textContent).toBe("Claude 错误慢请求");
      expect(apply.getAttribute("title")).toBe("Claude · 错误 · 搜索：timeout · 结果：超时 · 端点：/v1/responses · 状态码：502 · 错误：upstream failed · 耗时 ≥ 5.00s · 耗时 < 300ms · 搜索回退：回退失败");
      expect(JSON.parse(window.localStorage.getItem(LOG_VIEWS_STORAGE_KEY) ?? "[]")).toHaveLength(1);

      await act(async () => { apply.click(); });
      expect(setters.onRouteFilterChange).toHaveBeenLastCalledWith("claude");
      expect(setters.onStatusFilterChange).toHaveBeenLastCalledWith("error");
      expect(setters.onHostFilterChange).toHaveBeenLastCalledWith(ALL_HOSTS_FILTER);
      expect(setters.onSearchFilterChange).toHaveBeenLastCalledWith("timeout");
      expect(setters.onResponseModelFilterChange).toHaveBeenLastCalledWith(undefined);
      expect(setters.onKeyNameFilterChange).toHaveBeenLastCalledWith(undefined);
      expect(setters.onOutcomeFilterChange).toHaveBeenLastCalledWith("timeout");
      expect(setters.onEndpointFilterChange).toHaveBeenLastCalledWith("/v1/responses");
      expect(setters.onStatusCodeFilterChange).toHaveBeenLastCalledWith(502);
      expect(setters.onErrorSummaryFilterChange).toHaveBeenLastCalledWith("upstream failed");
      expect(setters.onMinDurationMsChange).toHaveBeenLastCalledWith(5000);
      expect(setters.onMaxDurationMsChange).toHaveBeenLastCalledWith(300);
      expect(setters.onSearchRecoveryFilterChange).toHaveBeenLastCalledWith("failed");
      expect(setters.onDrilldownChange).toHaveBeenLastCalledWith(undefined);

      const remove = container.querySelector<HTMLButtonElement>(".logs-saved-view-remove")!;
      expect(remove.getAttribute("aria-label")).toBe("删除视图 Claude 错误慢请求");
      await act(async () => { remove.click(); });
      expect(container.querySelector(".logs-saved-view-apply")).toBeNull();
      expect(JSON.parse(window.localStorage.getItem(LOG_VIEWS_STORAGE_KEY) ?? "[]")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("disables saving when no filter is active and restores views on remount", async () => {
    stubEnv();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogsPage {...logsProps([log("row-1")])} />));
      expect(container.querySelector<HTMLButtonElement>(".logs-saved-view-save")!.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }

    writeLogViews([createLogSavedView("错误", { route: "all", status: "error", host: ALL_HOSTS_FILTER, search: "" }, 1)]);
    const second = document.createElement("div");
    document.body.append(second);
    const secondRoot = createRoot(second);
    try {
      await act(async () => secondRoot.render(<LogsPage {...logsProps([log("row-1")])} />));
      expect(second.querySelector(".logs-saved-view-apply")?.textContent).toBe("错误");
    } finally {
      await act(async () => secondRoot.unmount());
    }
  });
});

describe("copy filter link", () => {
  it("copies a shareable link of the current filters", async () => {
    stubEnv();
    const writeText = vi.fn(async (_value: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    window.history.replaceState(null, "", "/?x=1");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1")], {
        routeFilter: "claude", statusFilter: "error", hostFilter: "api.example", searchFilter: "timeout",
        responseModelFilter: "gpt-a", keyNameFilter: null, outcomeFilter: "timeout", endpointFilter: "/v1/responses", statusCodeFilter: 502, errorSummaryFilter: "upstream failed", minDurationMs: 5000, maxDurationMs: 300, minFirstTokenMs: 3000, maxFirstTokenMs: 500, minPostFirstTokenMs: 3000, maxPostFirstTokenMs: 500, minGenerationTps: 30, maxGenerationTps: 120, searchRecoveryFilter: "native_error"
      })} />); });
      const button = container.querySelector<HTMLButtonElement>("button.logs-copy-filter-link")!;
      expect(button.getAttribute("aria-label")).toBe("复制当前筛选链接");
      await act(async () => {
        button.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/?x=1#logs?route=claude&status=error&host=api.example&q=timeout&response_model=gpt-a&key_name=&outcome=timeout&endpoint=%2Fv1%2Fresponses&status_code=502&error_summary=upstream+failed&min_duration_ms=5000&max_duration_ms=300&min_first_token_ms=3000&max_first_token_ms=500&min_post_first_token_ms=3000&max_post_first_token_ms=500&min_generation_tps=30&max_generation_tps=120&search_recovery=native_error`
      );
      expect(button.textContent).toContain("已复制");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
