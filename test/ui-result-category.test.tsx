// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import { logFiltersToQuery, readLogFiltersFromHash } from "../src/ui/logs/log-filter-url.js";
import { buildLogDiagnosticsBundle } from "../src/ui/logs/log-diagnostics.js";
import { LOG_CSV_HEADER, serializeLogCsv } from "../src/ui/logs/log-export.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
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

describe("request result category UI", () => {
  it("round-trips result_category through the log filter URL", () => {
    const query = logFiltersToQuery({ route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", resultCategory: "rate_limit" });
    expect(query).toBe("result_category=rate_limit");
    expect(readLogFiltersFromHash(`#logs?${query}`).resultCategory).toBe("rate_limit");
    expect(readLogFiltersFromHash("#logs?result_category=").resultCategory).toBeNull();
    expect(readLogFiltersFromHash("#logs?result_category=bogus").resultCategory).toBeUndefined();
  });

  it("offers category choices, shows the chip and clears it", async () => {
    stubEnv();
    const onResultCategoryFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { result_category: "rate_limit" })], { onResultCategoryFilterChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="结果类别：全部结果类别"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual([
        "全部结果类别", "成功", "客户端取消", "鉴权失败", "额度不足", "限流", "模型不兼容", "请求形状", "传输/流失败", "未记录类别"
      ]);
      await act(async () => { options[5].click(); });
      expect(onResultCategoryFilterChange).toHaveBeenCalledWith("rate_limit");
    } finally {
      await act(async () => root.unmount());
    }

    const filtered = document.createElement("div");
    document.body.append(filtered);
    const filteredRoot = createRoot(filtered);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { result_category: "rate_limit" })], {
        resultCategoryFilter: "rate_limit",
        onResultCategoryFilterChange
      })} />); });
      expect(filtered.querySelector(".logs-filter-options summary")?.textContent).toContain("结果类别：限流");
      const chip = filtered.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除结果类别筛选"]')!;
      expect(chip.textContent).toBe("结果类别：限流 ×");
      await act(async () => { chip.click(); });
      expect(onResultCategoryFilterChange).toHaveBeenLastCalledWith(undefined);
      await act(async () => { filtered.querySelector<HTMLElement>("tr.log-row")!.click(); });
      expect(filtered.textContent).toContain("限流 · rate_limit");
      const button = filtered.querySelector<HTMLButtonElement>(".log-detail-filter-result-category")!;
      expect(button).not.toBeNull();
      expect(button.getAttribute("aria-label")).toBe("筛选同结果类别 限流");
      await act(async () => { button.click(); });
      expect(onResultCategoryFilterChange).toHaveBeenLastCalledWith("rate_limit");
    } finally {
      await act(async () => filteredRoot.unmount());
    }
  });

  it("exports result_category in diagnostics JSON and CSV", () => {
    const entry = log("row-export", { status: 429, result_category: "rate_limit" });
    const bundle = buildLogDiagnosticsBundle(entry, new Date("2027-01-01T00:00:00.000Z"));
    expect(bundle.request.result_category).toBe("rate_limit");
    expect(LOG_CSV_HEADER).toContain("result_category");
    const csv = serializeLogCsv([entry], new Date("2027-01-01T00:00:00.000Z"));
    const [headerLine, rowLine] = csv.replace(/^\uFEFF/, "").trim().split("\n");
    const header = headerLine.split(",");
    expect(header).toContain("result_category");
    expect(rowLine.split(",")[header.indexOf("result_category")]).toBe("rate_limit");
  });
});
