// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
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
});

function log(id: string, index: number): RequestLogEntry {
  const stamp = (value: number) => String(value).padStart(2, "0");
  return {
    request_id: id, sequence: 10 - index, time: `2026-12-27T00:00:${stamp(index)}Z`, completed_at: `2026-12-27T00:00:${stamp(index + 1)}Z`,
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

function stubEnv() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
}

it("reads a linked request outside the loaded window by ID, pins it and dismisses with the hash", async () => {
  stubEnv();
  const fetchMock = vi.fn(async (_input: string, _init?: RequestInit) => ({
    ok: true, status: 200, statusText: "OK", json: async () => log("row-old", 9)
  }));
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/#logs?open=row-old");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", 0)])} />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/logs/row-old");
    const pinned = container.querySelector(".logs-linked-request");
    expect(pinned).not.toBeNull();
    expect(pinned!.textContent).toContain("链接指向的请求");
    expect(pinned!.querySelector(".log-detail-panel")?.textContent).toContain("row-old");
    expect(window.location.hash).toBe("#logs?open=row-old");

    const close = pinned!.querySelector<HTMLButtonElement>(".log-detail-close")!;
    await act(async () => { close.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector(".logs-linked-request")).toBeNull();
    expect(window.location.hash).toBe("#logs");
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows a readable error with retry and dismiss when the linked request cannot be read", async () => {
  stubEnv();
  const fetchMock = vi.fn(async (_input: string, _init?: RequestInit) => ({
    ok: false, status: 404, statusText: "Not Found", json: async () => ({ error: "Request ID not found" })
  }));
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/#logs?open=row-missing");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", 0)])} />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const alert = container.querySelector(".logs-linked-request-error");
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("无法按链接读取请求 row-missing：Request ID not found");
    expect(container.querySelector(".logs-linked-request")).toBeNull();

    const retry = [...alert!.querySelectorAll("button")].find((button) => button.textContent === "重试")!;
    await act(async () => { retry.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const dismiss = [...container.querySelectorAll<HTMLButtonElement>(".logs-linked-request-error button")]
      .find((button) => button.textContent === "忽略")!;
    await act(async () => { dismiss.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector(".logs-linked-request-error")).toBeNull();
    expect(window.location.hash).toBe("#logs");
  } finally {
    await act(async () => root.unmount());
  }
});

it("does not fetch when the linked request is already in the loaded window", async () => {
  stubEnv();
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/#logs?open=row-2");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", 0), log("row-2", 1)])} />); });
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.querySelector(".logs-linked-request")).toBeNull();
    expect(container.querySelectorAll<HTMLElement>("tr.log-row")[1].getAttribute("aria-expanded")).toBe("true");
  } finally {
    await act(async () => root.unmount());
  }
});
