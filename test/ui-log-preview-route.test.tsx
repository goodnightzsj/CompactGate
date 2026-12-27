// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import { previewInputFromLog } from "../src/ui/routes/route-preview-from-log.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function entry(overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: "req-preview", sequence: 1, time: "2026-12-27T00:00:00Z", completed_at: "2026-12-27T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "stream",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "synthetic",
    target_model: "synthetic", response_model: "synthetic", status: 200, duration_ms: 10, first_token_ms: 5,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "synthetic.invalid", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

it("prefills method, path and body from a log entry", () => {
  expect(previewInputFromLog(entry({
    method: "POST", path: "/v1/responses", incoming_request_body: "{\"model\":\"x\"}"
  }))).toEqual({ method: "POST", path: "/v1/responses", body: "{\"model\":\"x\"}", headers: "{}" });
  expect(previewInputFromLog(entry({
    method: "get", path: "/v1/models", incoming_request_body: null
  }))).toEqual({ method: "GET", path: "/v1/models", body: "", headers: "{}" });
  expect(previewInputFromLog(entry({
    method: "POST", path: "/v1/responses/compact", incoming_request_body: null
  })).body).toBe("");
});

it("shows the route preview action only when a handler is provided", () => {
  const hidden = renderToStaticMarkup(<LogDetailPanel entry={entry()} />);
  expect(hidden).not.toContain("路由试算");
  const shown = renderToStaticMarkup(<LogDetailPanel entry={entry()} onPreviewRoute={noop} />);
  expect(shown).toContain('aria-label="在路由页试算此请求"');
  expect(shown).toContain("路由试算");
});

it("calls onPreviewRoute with the expanded log entry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onPreviewRoute = vi.fn();
  const logs = [entry({ request_id: "row-1", incoming_request_body: "{\"model\":\"m\"}" })];
  const props: ComponentProps<typeof LogsPage> = {
    logs, logCounts: { all: 1, primary: 1, compact: 0, claude: 0 }, providerCounts: { all: 1, openai: 1, claude: 0 },
    statusCounts: { all: 1, normal: 1, error: 0 }, totalLogCount: 1, allLogCount: 1, hostOptions: [],
    hasMoreLogs: false, isLoadingLogs: false, isLoadingMoreLogs: false, hasStaleLogs: false,
    routeFilter: "all", statusFilter: "all", hostFilter: ALL_HOSTS_FILTER, searchFilter: "", error: null,
    onDrilldownChange: noop, onRouteFilterChange: noop, onStatusFilterChange: noop, onHostFilterChange: noop,
    onSearchFilterChange: noop, onLoadMore: noop, onRetryLogs: noop, onOpenSamples: noop, onPreviewRoute
  };
  try {
    await act(async () => { root.render(<LogsPage {...props} />); });
    const row = container.querySelector<HTMLElement>("tr.log-row")!;
    await act(async () => { row.click(); });
    const button = container.querySelector<HTMLButtonElement>(".log-detail-preview-route")!;
    expect(button.getAttribute("aria-label")).toBe("在路由页试算此请求");
    await act(async () => { button.click(); });
    expect(onPreviewRoute).toHaveBeenCalledTimes(1);
    expect(onPreviewRoute.mock.calls[0][0]).toMatchObject({
      request_id: "row-1",
      method: "POST",
      path: "/v1/responses",
      incoming_request_body: "{\"model\":\"m\"}"
    });
  } finally {
    await act(async () => root.unmount());
  }
});
