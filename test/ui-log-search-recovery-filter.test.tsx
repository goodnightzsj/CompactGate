// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER, emptyLogPage, fetchLogPage, mergeLiveLogPage, replayLiveLogEvents } from "../src/ui/logs/log-utils.js";
import type { LogSearchRecoveryFilter, RequestLogEntry, WebSearchRecoveryLog } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

function recovery(overrides: Partial<WebSearchRecoveryLog> = {}): WebSearchRecoveryLog {
  return {
    reason: "native_error", native_status: 502, native_error: "upstream unavailable",
    providers: ["mysearch"], searches: 1, model_rounds: 2, outcome: "failed",
    ...overrides
  };
}

function log(id: string, overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: id, sequence: 5, time: "2026-12-28T00:00:00Z", completed_at: "2026-12-28T00:00:01Z",
    route: "claude", method: "POST", path: "/anthropic/v1/messages", endpoint: "/anthropic/v1/messages", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "claude-haiku-4-5-20251001",
    target_model: "deepseek-v4.1-flash-sg", response_model: "deepseek-v4.1-flash-sg", response_model_source: "upstream",
    status: 502, duration_ms: 10, first_token_ms: 5, input_tokens: 1, output_tokens: 1, cached_input_tokens: null,
    cached_output_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null, generation_sample: null,
    web_search_recovery: null,
    ...overrides
  } as RequestLogEntry;
}

function logsProps(logs: RequestLogEntry[], overrides: Partial<ComponentProps<typeof LogsPage>> = {}): ComponentProps<typeof LogsPage> {
  return {
    logs, logCounts: { all: logs.length, primary: 0, compact: 0, claude: logs.length },
    providerCounts: { all: logs.length, openai: 0, claude: logs.length },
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

// mergeLiveLogPage / replayLiveLogEvents positional slots before the
// searchRecovery filter: route, status, host, search, operation, drilldown,
// responseModel, keyName, minDuration, maxDuration, outcome, endpoint,
// statusCode, errorSummary, minFirstToken, maxFirstToken, minPostFirstToken,
// maxPostFirstToken, minGenerationTps, maxGenerationTps.
const LIVE_ARGS = [
  "all", "all", ALL_HOSTS_FILTER, "", "insert",
  undefined, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined
] as const;

describe("search recovery filter", () => {
  it("matches live rows by record presence, outcome and reason", () => {
    const filtered = (entry: RequestLogEntry, filter: LogSearchRecoveryFilter) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, filter).logs.map((row) => row.request_id);
    const failed = log("failed", { web_search_recovery: recovery() });
    const success = log("success", {
      web_search_recovery: recovery({ reason: "unsupported", outcome: "success", native_status: 400, native_error: undefined })
    });
    const always = log("always", {
      web_search_recovery: recovery({ reason: "always", outcome: "success", native_status: null, native_error: undefined, providers: ["tavily"] })
    });
    const none = log("none", { web_search_recovery: null });
    expect(filtered(failed, "any")).toEqual(["failed"]);
    expect(filtered(none, "any")).toEqual([]);
    expect(filtered(failed, "failed")).toEqual(["failed"]);
    expect(filtered(success, "failed")).toEqual([]);
    expect(filtered(success, "success")).toEqual(["success"]);
    expect(filtered(always, "success")).toEqual(["always"]);
    expect(filtered(failed, "native_error")).toEqual(["failed"]);
    expect(filtered(success, "native_error")).toEqual([]);
    expect(filtered(success, "unsupported")).toEqual(["success"]);
    expect(filtered(always, "always")).toEqual(["always"]);
    // Unknown reasons or outcomes are malformed records and never match.
    const malformed = log("malformed", { web_search_recovery: recovery({ reason: "unknown" as never }) });
    expect(filtered(malformed, "any")).toEqual([]);
    expect(filtered(malformed, "failed")).toEqual([]);
  });

  it("offers search recovery choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onSearchRecoveryFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<LogsPage {...logsProps([log("row-1", { web_search_recovery: recovery() })], { onSearchRecoveryFilterChange })} />);
      });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="搜索回退：全部搜索回退"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual([
        "全部搜索回退", "已回退", "回退成功", "回退失败", "原生不支持", "已记忆不支持", "跨协议", "原生失败", "始终 MCP"
      ]);
      await act(async () => { options[7].click(); });
      expect(onSearchRecoveryFilterChange).toHaveBeenCalledWith("native_error");
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => {
        filteredRoot.render(<LogsPage {...logsProps([log("row-2", { web_search_recovery: recovery() })], {
          searchRecoveryFilter: "failed",
          onSearchRecoveryFilterChange
        })} />);
      });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("搜索回退：回退失败");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除搜索回退筛选"]')!;
      expect(chip.textContent).toBe("搜索回退：回退失败 ×");
      await act(async () => { chip.click(); });
      expect(onSearchRecoveryFilterChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }
  });

  it("sends search_recovery to the logs API and replays it over live events", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(emptyLogPage(10))));
    await fetchLogPage({
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "",
      searchRecovery: "native_error", limit: 10, offset: 0
    });
    const params = new URL(String(fetcher.mock.calls[0][0]), "http://localhost").searchParams;
    expect(params.get("search_recovery")).toBe("native_error");

    const replayed = replayLiveLogEvents(
      emptyLogPage(10),
      [
        { operation: "insert", entry: log("failed", { web_search_recovery: recovery() }) },
        { operation: "insert", entry: log("success", {
          web_search_recovery: recovery({ reason: "unsupported", outcome: "success", native_status: 400, native_error: undefined })
        }) },
        { operation: "insert", entry: log("none", { web_search_recovery: null }) }
      ],
      "all", "all", ALL_HOSTS_FILTER, "",
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      undefined, undefined, "failed"
    );
    expect(replayed.logs.map((entry) => entry.request_id)).toEqual(["failed"]);
  });

  it("renders the search recovery detail section and filters by its reason", async () => {
    stubEnv();
    const onFilterSearchRecovery = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      const entry = log("detail", { web_search_recovery: recovery({ providers: ["mysearch", "tavily"] }) });
      await act(async () => { root.render(<LogDetailPanel entry={entry} onFilterSearchRecovery={onFilterSearchRecovery} />); });
      const section = container.querySelector(".log-detail-search-recovery")!;
      expect(section).not.toBeNull();
      expect(section.querySelector("h3")?.textContent).toBe("搜索回退");
      expect(section.querySelector(".log-detail-note")?.textContent).toBe("回退失败");
      const fields = [...section.querySelectorAll(".log-detail-field")].map((field) => [
        field.querySelector("dt")?.textContent, field.querySelector("dd")?.textContent
      ]);
      expect(fields).toEqual([
        ["触发原因", "原生失败"],
        ["回退结果", "回退失败"],
        ["原生状态", "502"],
        ["MCP 提供方", "MySearch → Tavily"],
        ["MCP 搜索次数", "1"],
        ["模型轮次", "2"],
        ["原生错误", "upstream unavailable"]
      ]);
      await act(async () => { section.querySelector<HTMLButtonElement>(".log-detail-filter-search-recovery")!.click(); });
      expect(onFilterSearchRecovery).toHaveBeenCalledWith("native_error");
    } finally {
      await act(async () => root.unmount());
    }

    const plain = document.createElement("div");
    document.body.append(plain);
    const plainRoot = createRoot(plain);
    try {
      await act(async () => { plainRoot.render(<LogDetailPanel entry={log("plain")} />); });
      expect(plain.querySelector(".log-detail-search-recovery")).toBeNull();
    } finally {
      await act(async () => plainRoot.unmount());
    }
  });
});
