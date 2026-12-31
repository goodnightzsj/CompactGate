// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function log(id: string): RequestLogEntry {
  return {
    request_id: id, sequence: 1, time: "2026-12-28T00:00:00Z", completed_at: "2026-12-28T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "gpt-a",
    target_model: "gpt-a", response_model: "gpt-a", status: 200, duration_ms: 10, first_token_ms: 5,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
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

describe("logs filter toolbar", () => {
  it("keeps advanced filters in a popover closed by default and closes it on Escape, outside pointer or 收起", async () => {
    stubEnv();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogsPage {...logsProps([log("row-1")])} />));
      const details = container.querySelector<HTMLDetailsElement>(".logs-filter-options")!;
      expect(details.open).toBe(false);
      const open = async () => {
        await act(async () => {
          details.open = true;
          details.dispatchEvent(new Event("toggle"));
        });
      };
      await open();
      expect(details.open).toBe(true);
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(details.open).toBe(false);
      await open();
      await act(async () => { container.querySelector(".page-header h2")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
      expect(details.open).toBe(false);
      await open();
      await act(async () => { container.querySelector<HTMLButtonElement>(".logs-filter-close")!.click(); });
      expect(details.open).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("flips and height-clamps the desktop filter panel when there is no room below", async () => {
    stubEnv();
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const toolbar = this.classList.contains("logs-toolbar");
      return {
        x: 0, y: toolbar ? 690 : 0, top: toolbar ? 690 : 0, left: 0, right: 0,
        bottom: toolbar ? 740 : 0, width: 0, height: toolbar ? 50 : 0, toJSON: () => ({})
      } as DOMRect;
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogsPage {...logsProps([log("row-1")])} />));
      const details = container.querySelector<HTMLDetailsElement>(".logs-filter-options")!;
      await act(async () => {
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
      const panel = details.querySelector<HTMLElement>(".logs-filter-panel")!;
      expect(details.classList.contains("is-up")).toBe(true);
      expect(panel.style.maxHeight).not.toBe("");
      expect(Number.parseFloat(panel.style.maxHeight)).toBeGreaterThan(160);
    } finally {
      rectSpy.mockRestore();
      await act(async () => root.unmount());
    }
  });

  it("keeps route and status in the primary row and groups the remaining advanced filters", async () => {
    stubEnv();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogsPage {...logsProps([log("row-1")])} />));
      const primary = container.querySelector(".logs-primary-filters")!;
      expect(primary.querySelector('button[aria-label^="通道："]')).not.toBeNull();
      expect(primary.querySelector('button[aria-label^="状态："]')).not.toBeNull();
      const panel = container.querySelector(".logs-filter-panel")!;
      expect([...panel.querySelectorAll(".logs-filter-group")].map((group) => group.getAttribute("aria-label")))
        .toEqual(["来源", "结果", "耗时与速度"]);
      expect(panel.querySelectorAll(".custom-select")).toHaveLength(16);
      expect(container.querySelector(".logs-filter-options summary")?.textContent).toContain("更多筛选");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
