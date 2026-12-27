// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { DashboardRecentRequests } from "../src/ui/dashboard/DashboardRecentRequests.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(window.navigator, "clipboard");
});

function log(id: string, index: number): RequestLogEntry {
  return {
    request_id: id, sequence: 10 - index, time: `2026-12-27T00:00:0${index}Z`, completed_at: `2026-12-27T00:00:0${index + 1}Z`,
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "stream",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "synthetic",
    target_model: "synthetic", response_model: "synthetic", status: 200, duration_ms: 10, first_token_ms: 5,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "synthetic.invalid", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null
  } as RequestLogEntry;
}

function logsProps(logs: RequestLogEntry[]): ComponentProps<typeof LogsPage> {
  return {
    logs, logCounts: { all: logs.length, primary: logs.length, compact: 0, claude: 0 },
    providerCounts: { all: logs.length, openai: logs.length, claude: 0 },
    statusCounts: { all: logs.length, normal: logs.length, error: 0 },
    totalLogCount: logs.length, allLogCount: logs.length, hostOptions: [],
    hasMoreLogs: false, isLoadingLogs: false, isLoadingMoreLogs: false, hasStaleLogs: false,
    routeFilter: "all", statusFilter: "all", hostFilter: ALL_HOSTS_FILTER, searchFilter: "", error: null,
    onDrilldownChange: noop, onRouteFilterChange: noop, onStatusFilterChange: noop, onHostFilterChange: noop,
    onSearchFilterChange: noop, onLoadMore: noop, onRetryLogs: noop, onOpenSamples: noop
  };
}

it("expands the request named by open=, mirrors toggles back into the hash and copies the link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
  const writeText = vi.fn(async (_value: string) => undefined);
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText }, configurable: true });
  window.history.replaceState(null, "", "/#logs?route=primary&open=row-2");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const logs = [log("row-1", 0), log("row-2", 1), log("row-3", 2)];
  try {
    await act(async () => { root.render(<LogsPage {...logsProps(logs)} />); });
    await act(async () => { await Promise.resolve(); });
    const rows = [...container.querySelectorAll<HTMLElement>("tr.log-row")];
    expect(rows).toHaveLength(3);
    expect(rows[1].getAttribute("aria-expanded")).toBe("true");
    expect(rows[0].getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".log-detail-panel")).not.toBeNull();
    expect(window.location.hash).toBe("#logs?route=primary&open=row-2");

    const copyLink = container.querySelector<HTMLButtonElement>(".log-detail-copy-link")!;
    expect(copyLink.getAttribute("aria-label")).toBe("复制请求链接");
    await act(async () => { copyLink.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}${window.location.pathname}#logs?route=primary&open=row-2`
    );
    expect(copyLink.textContent).toContain("已复制");

    await act(async () => { rows[0].click(); });
    expect(rows[0].getAttribute("aria-expanded")).toBe("true");
    expect(rows[1].getAttribute("aria-expanded")).toBe("false");
    expect(window.location.hash).toBe("#logs?route=primary&open=row-1");

    await act(async () => { rows[0].click(); });
    expect(window.location.hash).toBe("#logs?route=primary");
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers an open-in-logs action from the dashboard recent request detail", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onOpenLog = vi.fn();
  try {
    await act(async () => {
      root.render(<DashboardRecentRequests logs={[log("row-1", 0)]} totalCount={1} listen="127.0.0.1:7865" onOpenLog={onOpenLog} />);
    });
    const row = container.querySelector<HTMLElement>("tr.log-row")!;
    await act(async () => { row.click(); });
    const button = container.querySelector<HTMLButtonElement>(".dashboard-request-open-log")!;
    expect(button.textContent).toBe("在日志中打开");
    await act(async () => { button.click(); });
    expect(onOpenLog).toHaveBeenCalledExactlyOnceWith("row-1");
  } finally {
    await act(async () => root.unmount());
  }
});
