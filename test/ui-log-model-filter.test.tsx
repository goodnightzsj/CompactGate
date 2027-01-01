// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER, emptyLogPage, mergeLiveLogPage } from "../src/ui/logs/log-utils.js";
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
    request_id: id, sequence: 5, time: "2026-12-27T00:00:00Z", completed_at: "2026-12-27T00:00:01Z",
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

describe("response model filter", () => {
  it("matches the effective response model in live merges", () => {
    const filtered = (entry: RequestLogEntry, model: string | null) =>
      mergeLiveLogPage(emptyLogPage(10), entry, { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", responseModel: model }, "insert");
    expect(filtered(log("match"), "gpt-a").logs.map((entry) => entry.request_id)).toEqual(["match"]);
    expect(filtered(log("other"), "gpt-b").logs).toEqual([]);
    const fallback = log("fallback", {
      target_model: "gpt-fallback", response_model: "gpt-declared", response_model_source: "target_fallback"
    });
    expect(filtered(fallback, "gpt-fallback").logs.map((entry) => entry.request_id)).toEqual(["fallback"]);
    const unknown = log("unknown", { response_model: null, response_model_source: "unavailable" });
    expect(filtered(unknown, null).logs.map((entry) => entry.request_id)).toEqual(["unknown"]);
    expect(filtered(unknown, "gpt-a").logs).toEqual([]);
  });

  it("filters by the detail button's effective model and shows the active chip", async () => {
    stubEnv();
    const onResponseModelFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1")], { onResponseModelFilterChange })} />); });
      await act(async () => { container.querySelector<HTMLElement>("tr.log-row")!.click(); });
      const button = container.querySelector<HTMLButtonElement>(".log-detail-filter-model")!;
      expect(button).not.toBeNull();
      expect(button.getAttribute("aria-label")).toBe("筛选同响应模型 gpt-a");
      await act(async () => { button.click(); });
      expect(onResponseModelFilterChange).toHaveBeenCalledWith("gpt-a");
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const unknownRoot = createRoot(second);
    try {
      const unknownRow = log("row-2", { response_model: null, response_model_source: "unavailable" });
      await act(async () => { unknownRoot.render(<LogsPage {...logsProps([unknownRow], {
        responseModelFilter: null,
        onResponseModelFilterChange
      })} />); });
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除响应模型筛选"]')!;
      expect(chip.textContent).toBe("响应模型：未识别模型 ×");
      await act(async () => { chip.click(); });
      expect(onResponseModelFilterChange).toHaveBeenLastCalledWith(undefined);
      await act(async () => { second.querySelector<HTMLElement>("tr.log-row")!.click(); });
      const unknownButton = second.querySelector<HTMLButtonElement>(".log-detail-filter-model")!;
      expect(unknownButton.getAttribute("aria-label")).toBe("筛选同响应模型 未识别模型");
      await act(async () => { unknownButton.click(); });
      expect(onResponseModelFilterChange).toHaveBeenLastCalledWith(null);
    } finally {
      await act(async () => unknownRoot.unmount());
    }
  });
});
