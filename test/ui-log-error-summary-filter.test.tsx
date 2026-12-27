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
    request_id: id, sequence: 5, time: "2026-12-28T00:00:00Z", completed_at: "2026-12-28T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/v1/responses", request_type: "http",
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

describe("error summary filter", () => {
  it("matches the trimmed error summary in live merges", () => {
    const filtered = (entry: RequestLogEntry, errorSummary?: string) =>
      mergeLiveLogPage(emptyLogPage(10), entry, "all", "all", ALL_HOSTS_FILTER, "", "insert", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, errorSummary);
    expect(filtered(log("match", { error_summary: "upstream failed" }), "upstream failed").logs.map((entry) => entry.request_id)).toEqual(["match"]);
    expect(filtered(log("padded", { error_summary: "  upstream failed  " }), "upstream failed").logs.map((entry) => entry.request_id)).toEqual(["padded"]);
    expect(filtered(log("other", { error_summary: "boom" }), "upstream failed").logs).toEqual([]);
    expect(filtered(log("none", { error_summary: null }), "upstream failed").logs).toEqual([]);
    expect(filtered(log("blank", { error_summary: "   " }), "upstream failed").logs).toEqual([]);
  });

  it("shows the chip, clears it and offers 筛同错误 for rows with an error summary", async () => {
    stubEnv();
    const onErrorSummaryFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([
        log("row-1", { status: 502, error_summary: "upstream failed" }),
        log("row-2", { status: 500, error_summary: "  padded message  " }),
        log("row-3", { status: 200, error_summary: null })
      ], { errorSummaryFilter: "upstream failed", onErrorSummaryFilterChange })} />); });
      expect(container.querySelector(".logs-filter-options summary")?.textContent).toContain("错误：upstream failed");
      const chip = container.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除错误摘要筛选"]')!;
      expect(chip).not.toBeNull();
      expect(chip.textContent).toBe("错误：upstream failed ×");
      await act(async () => { chip.click(); });
      expect(onErrorSummaryFilterChange).toHaveBeenLastCalledWith(undefined);

      await act(async () => { container.querySelector<HTMLElement>('tr.log-row[data-log-id="row-1"]')!.click(); });
      const button = container.querySelector<HTMLButtonElement>("#desktop-log-detail-row-1 .log-detail-filter-error")!;
      expect(button).not.toBeNull();
      expect(button.textContent).toBe("筛同错误");
      expect(button.getAttribute("aria-label")).toBe("筛选同错误 upstream failed");
      await act(async () => { button.click(); });
      expect(onErrorSummaryFilterChange).toHaveBeenLastCalledWith("upstream failed");

      // The detail button passes the trimmed summary, matching the stats bucket.
      await act(async () => { container.querySelector<HTMLElement>('tr.log-row[data-log-id="row-2"]')!.click(); });
      const paddedButton = container.querySelector<HTMLButtonElement>("#desktop-log-detail-row-2 .log-detail-filter-error")!;
      expect(paddedButton.getAttribute("aria-label")).toBe("筛选同错误 padded message");
      await act(async () => { paddedButton.click(); });
      expect(onErrorSummaryFilterChange).toHaveBeenLastCalledWith("padded message");

      // A row without an error summary offers no 筛同错误 button.
      await act(async () => { container.querySelector<HTMLElement>('tr.log-row[data-log-id="row-3"]')!.click(); });
      expect(container.querySelector("#desktop-log-detail-row-3")).not.toBeNull();
      expect(container.querySelector("#desktop-log-detail-row-3 .log-detail-filter-error")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
