// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

function entry(overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: "req-inspector", sequence: 1, time: "2026-12-27T00:00:00Z", completed_at: "2026-12-27T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "stream",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "synthetic",
    target_model: "synthetic", response_model: "synthetic", status: 200, duration_ms: 1500, first_token_ms: 200,
    input_tokens: 100, output_tokens: 20, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 120,
    upstream_host: "upstream.example.test", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

it("renders the request summary strip and hides the host filter without a callback", () => {
  const markup = renderToStaticMarkup(<LogDetailPanel entry={entry()} />);
  expect(markup).toContain('aria-label="请求摘要"');
  expect(markup).toContain("总耗时");
  expect(markup).toContain("1.50s");
  expect(markup).toContain("首响应");
  expect(markup).toContain("200ms");
  expect(markup).toContain("首响应后");
  expect(markup).toContain("1.30s");
  expect(markup).toContain("首响应后（总耗时 − 首响应）");
  expect(markup).toContain("Token");
  expect(markup).toContain("120");
  expect(markup).toContain("缓存命中");
  expect(markup).not.toContain("筛同上游");
});

it("calls onFilterHost with the request's upstream host", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const filter = vi.fn();
  try {
    await act(async () => root.render(<LogDetailPanel entry={entry()} onFilterHost={filter} />));
    const button = container.querySelector<HTMLButtonElement>(".log-detail-filter-host")!;
    expect(button.getAttribute("aria-label")).toBe("筛选同上游 upstream.example.test");
    await act(async () => button.click());
    expect(filter).toHaveBeenCalledExactlyOnceWith("upstream.example.test");
  } finally {
    await act(async () => root.unmount());
  }
});

it("wires the log page host filter through the expanded detail", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const filterHost = vi.fn();
  const logs = [entry()];
  const props: ComponentProps<typeof LogsPage> = {
    logs, logCounts: { all: 1, primary: 1, compact: 0, claude: 0 }, providerCounts: { all: 1, openai: 1, claude: 0 },
    statusCounts: { all: 1, normal: 1, error: 0 }, totalLogCount: 1, allLogCount: 1, hostOptions: [],
    hasMoreLogs: false, isLoadingLogs: false, isLoadingMoreLogs: false, hasStaleLogs: false,
    routeFilter: "all", statusFilter: "all", hostFilter: ALL_HOSTS_FILTER, searchFilter: "", error: null,
    onDrilldownChange: noop, onRouteFilterChange: noop, onStatusFilterChange: noop, onHostFilterChange: filterHost,
    onSearchFilterChange: noop, onLoadMore: noop, onRetryLogs: noop, onOpenSamples: noop
  };
  try {
    await act(async () => root.render(<LogsPage {...props} />));
    const row = container.querySelector<HTMLElement>("tr.log-row")!;
    await act(async () => row.click());
    const button = container.querySelector<HTMLButtonElement>(".log-detail-filter-host")!;
    await act(async () => button.click());
    expect(filterHost).toHaveBeenCalledExactlyOnceWith("upstream.example.test");
  } finally {
    await act(async () => root.unmount());
  }
});
