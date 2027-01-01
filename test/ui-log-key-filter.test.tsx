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

describe("upstream credential filter", () => {
  it("matches the exact key_name label in live merges, including the unlabeled group", () => {
    const filtered = (entry: RequestLogEntry, keyName: string | null) =>
      mergeLiveLogPage(emptyLogPage(10), entry, { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", keyName }, "insert");
    expect(filtered(log("match", { key_name: "primary-a" }), "primary-a").logs.map((entry) => entry.request_id)).toEqual(["match"]);
    expect(filtered(log("other", { key_name: "primary-b" }), "primary-a").logs).toEqual([]);
    const unlabeled = log("unlabeled", { key_name: null });
    expect(filtered(unlabeled, null).logs.map((entry) => entry.request_id)).toEqual(["unlabeled"]);
    expect(filtered(unlabeled, "primary-a").logs).toEqual([]);
  });

  it("filters by the detail button's credential label and shows the active chip", async () => {
    stubEnv();
    const onKeyNameFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { key_name: "primary-a" })], { onKeyNameFilterChange })} />); });
      await act(async () => { container.querySelector<HTMLElement>("tr.log-row")!.click(); });
      const button = container.querySelector<HTMLButtonElement>(".log-detail-filter-key")!;
      expect(button).not.toBeNull();
      expect(button.getAttribute("aria-label")).toBe("筛选同上游凭据 primary-a");
      await act(async () => { button.click(); });
      expect(onKeyNameFilterChange).toHaveBeenCalledWith("primary-a");
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const unlabeledRoot = createRoot(second);
    try {
      const unlabeledRow = log("row-2", { key_name: null });
      await act(async () => { unlabeledRoot.render(<LogsPage {...logsProps([unlabeledRow], {
        keyNameFilter: null,
        onKeyNameFilterChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("凭据：未标注凭据");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除上游凭据筛选"]')!;
      expect(chip.textContent).toBe("凭据：未标注凭据 ×");
      await act(async () => { chip.click(); });
      expect(onKeyNameFilterChange).toHaveBeenLastCalledWith(undefined);
      await act(async () => { second.querySelector<HTMLElement>("tr.log-row")!.click(); });
      const unlabeledButton = second.querySelector<HTMLButtonElement>(".log-detail-filter-key")!;
      expect(unlabeledButton.getAttribute("aria-label")).toBe("筛选同上游凭据 未标注凭据");
      await act(async () => { unlabeledButton.click(); });
      expect(onKeyNameFilterChange).toHaveBeenLastCalledWith(null);
    } finally {
      await act(async () => unlabeledRoot.unmount());
    }
  });
});
