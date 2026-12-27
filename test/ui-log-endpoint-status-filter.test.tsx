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

describe("endpoint and status code filters", () => {
  it("matches the exact display endpoint and status code in live merges", () => {
    const filtered = (entry: RequestLogEntry, endpoint?: string, statusCode?: number) =>
      mergeLiveLogPage(emptyLogPage(10), entry, "all", "all", ALL_HOSTS_FILTER, "", "insert", undefined, undefined, undefined, undefined, undefined, undefined, endpoint, statusCode);
    expect(filtered(log("match", { endpoint: "/v1/messages", status: 502 }), "/v1/messages", 502).logs.map((entry) => entry.request_id)).toEqual(["match"]);
    expect(filtered(log("other", { endpoint: "/v1/responses", status: 200 }), "/v1/messages").logs).toEqual([]);
    // Exact match: a longer path with the same prefix is not included.
    expect(filtered(log("sub", { endpoint: "/v1/responses/compact", status: 502 }), "/v1/responses").logs).toEqual([]);
    expect(filtered(log("ok", { endpoint: "/v1/messages", status: 200 }), "/v1/messages", 502).logs).toEqual([]);
  });

  it("offers endpoint and status code choices, shows chips and clears them", async () => {
    stubEnv();
    const onEndpointFilterChange = vi.fn();
    const onStatusCodeFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([
        log("row-1", { endpoint: "/v1/messages", status: 502 }),
        log("row-2", { endpoint: "/v1/responses", status: 200 })
      ], { onEndpointFilterChange, onStatusCodeFilterChange })} />); });
      const endpointTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="端点：全部端点"]')!;
      expect(endpointTrigger).not.toBeNull();
      await act(async () => { endpointTrigger.click(); });
      const endpointOptions = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(endpointOptions.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部端点", "/v1/messages", "/v1/responses"]);
      await act(async () => { endpointOptions[1].click(); });
      expect(onEndpointFilterChange).toHaveBeenCalledWith("/v1/messages");

      const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="状态码：全部状态码"]')!;
      expect(statusTrigger).not.toBeNull();
      await act(async () => { statusTrigger.click(); });
      const statusOptions = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(statusOptions.map((option) => option.querySelector("strong")?.textContent)).toEqual([
        "全部状态码", "200", "400", "401", "403", "404", "429", "500", "502", "503", "504"
      ]);
      await act(async () => { statusOptions[8].click(); });
      expect(onStatusCodeFilterChange).toHaveBeenCalledWith(502);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-3", { endpoint: "/v1/messages", status: 502 })], {
        endpointFilter: "/v1/messages",
        statusCodeFilter: 502,
        onEndpointFilterChange,
        onStatusCodeFilterChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("端点：/v1/messages");
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("状态码：502");
      expect(second.querySelector('button[aria-label="端点：/v1/messages"]')).not.toBeNull();
      expect(second.querySelector('button[aria-label="状态码：502"]')).not.toBeNull();
      const endpointChip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除端点筛选"]')!;
      expect(endpointChip.textContent).toBe("端点：/v1/messages ×");
      const statusChip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除状态码筛选"]')!;
      expect(statusChip.textContent).toBe("状态码：502 ×");
      await act(async () => { endpointChip.click(); });
      expect(onEndpointFilterChange).toHaveBeenLastCalledWith(undefined);
      await act(async () => { statusChip.click(); });
      expect(onStatusCodeFilterChange).toHaveBeenLastCalledWith(undefined);

      await act(async () => { second.querySelector<HTMLElement>("tr.log-row")!.click(); });
      const endpointButton = second.querySelector<HTMLButtonElement>(".log-detail-filter-endpoint")!;
      expect(endpointButton).not.toBeNull();
      expect(endpointButton.getAttribute("aria-label")).toBe("筛选同端点 /v1/messages");
      await act(async () => { endpointButton.click(); });
      expect(onEndpointFilterChange).toHaveBeenLastCalledWith("/v1/messages");
      const statusButton = second.querySelector<HTMLButtonElement>(".log-detail-filter-status")!;
      expect(statusButton.getAttribute("aria-label")).toBe("筛选同状态码 502");
      await act(async () => { statusButton.click(); });
      expect(onStatusCodeFilterChange).toHaveBeenLastCalledWith(502);
    } finally {
      await act(async () => filteredRoot.unmount());
    }
  });
});
