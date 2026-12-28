// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER, emptyLogPage, fetchLogPage, mergeLiveLogPage, replayLiveLogEvents } from "../src/ui/logs/log-utils.js";
import { logFilterHash, logFiltersToQuery, readLogFiltersFromHash } from "../src/ui/logs/log-filter-url.js";
import { sanitizeLogFilters } from "../src/ui/logs/log-views.js";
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
    route: "claude", method: "POST", path: "/anthropic/v1/messages", endpoint: "/anthropic/v1/messages", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "claude-sonnet-4-6",
    target_model: "claude-sonnet-4-6", response_model: "claude-sonnet-4-6", response_model_source: "upstream",
    status: 200, duration_ms: 10, first_token_ms: 5, input_tokens: 1, output_tokens: 1, cached_input_tokens: null,
    cached_output_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null, generation_sample: null,
    web_search_recovery: null, claude_scene: null,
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

// mergeLiveLogPage / replayLiveLogEvents positional slots before the scene
// filter: route, status, host, search, operation, drilldown, responseModel,
// keyName, minDuration, maxDuration, outcome, endpoint, statusCode,
// errorSummary, minFirstToken, maxFirstToken, minPostFirstToken,
// maxPostFirstToken, minGenerationTps, maxGenerationTps, searchRecovery.
const LIVE_ARGS = [
  "all", "all", ALL_HOSTS_FILTER, "", "insert",
  undefined, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined, undefined
] as const;

describe("Claude scene log filter", () => {
  it("matches live rows by recorded scene and never matches rows without one", () => {
    const filtered = (entry: RequestLogEntry, scene: "background" | "web_search" | "default") =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, scene).logs.map((row) => row.request_id);
    const background = log("background", { claude_scene: "background" });
    const webSearch = log("web_search", { claude_scene: "web_search" });
    const none = log("none", { claude_scene: null });
    expect(filtered(background, "background")).toEqual(["background"]);
    expect(filtered(webSearch, "background")).toEqual([]);
    expect(filtered(none, "background")).toEqual([]);
    expect(filtered(webSearch, "web_search")).toEqual(["web_search"]);

    const replayed = replayLiveLogEvents(
      emptyLogPage(10),
      [
        { operation: "insert", entry: background },
        { operation: "insert", entry: webSearch },
        { operation: "insert", entry: none }
      ],
      "all", "all", ALL_HOSTS_FILTER, "",
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, "background"
    );
    expect(replayed.logs.map((entry) => entry.request_id)).toEqual(["background"]);
  });

  it("offers scene choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onSceneFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<LogsPage {...logsProps([log("row-1", { claude_scene: "background" })], { onSceneFilterChange })} />);
      });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Claude 场景：全部场景"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual([
        "全部场景", "默认对话", "长上下文", "后台任务", "网页搜索", "思考", "图片输入"
      ]);
      await act(async () => { options[3].click(); });
      expect(onSceneFilterChange).toHaveBeenCalledWith("background");
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => {
        filteredRoot.render(<LogsPage {...logsProps([log("row-2", { claude_scene: "background" })], {
          sceneFilter: "background",
          onSceneFilterChange
        })} />);
      });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("Claude 场景：后台任务");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除 Claude 场景筛选"]')!;
      expect(chip.textContent).toBe("Claude 场景：后台任务 ×");
      await act(async () => { chip.click(); });
      expect(onSceneFilterChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }
  });

  it("sends scene to the logs API and round-trips through URL filters and saved views", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(emptyLogPage(10))));
    await fetchLogPage({
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "",
      scene: "web_search", limit: 10, offset: 0
    });
    const params = new URL(String(fetcher.mock.calls[0][0]), "http://localhost").searchParams;
    expect(params.get("scene")).toBe("web_search");

    const filters = {
      route: "claude" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "", scene: "background" as const
    };
    expect(logFiltersToQuery(filters)).toBe("route=claude&scene=background");
    expect(readLogFiltersFromHash(logFilterHash(filters, "#logs")!)).toEqual(filters);
    expect(readLogFiltersFromHash("#logs?scene=bogus")).toEqual({
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: ""
    });
    expect(sanitizeLogFilters({ ...filters, scene: "bogus" }).scene).toBeUndefined();
    expect(sanitizeLogFilters(filters).scene).toBe("background");
  });

  it("shows the scene in the log detail and filters by the same scene", async () => {
    stubEnv();
    const onFilterScene = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<LogDetailPanel entry={log("detail-scene", { claude_scene: "web_search" })} onFilterScene={onFilterScene} />);
      });
      expect(host.textContent).toContain("Claude 场景");
      expect(host.textContent).toContain("网页搜索");
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="筛选同 Claude 场景 网页搜索"]')!;
      expect(button.textContent).toBe("筛同场景");
      await act(async () => { button.click(); });
      expect(onFilterScene).toHaveBeenCalledWith("web_search");
    } finally {
      await act(async () => root.unmount());
    }

    const plain = document.createElement("div");
    document.body.append(plain);
    const plainRoot = createRoot(plain);
    try {
      await act(async () => {
        plainRoot.render(<LogDetailPanel entry={log("detail-plain", { claude_scene: null })} onFilterScene={onFilterScene} />);
      });
      expect(plain.querySelector(".log-detail-filter-scene")).toBeNull();
    } finally {
      await act(async () => plainRoot.unmount());
    }
  });
});
