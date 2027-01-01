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

describe("minimum duration filter", () => {
  it("matches slow requests in live merges, including the threshold itself", () => {
    const filtered = (entry: RequestLogEntry, minDurationMs: number) =>
      mergeLiveLogPage(emptyLogPage(10), entry, { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", minDurationMs }, "insert");
    expect(filtered(log("slow", { duration_ms: 1500 }), 1000).logs.map((entry) => entry.request_id)).toEqual(["slow"]);
    expect(filtered(log("boundary", { duration_ms: 1000 }), 1000).logs.map((entry) => entry.request_id)).toEqual(["boundary"]);
    expect(filtered(log("fast", { duration_ms: 999 }), 1000).logs).toEqual([]);
  });

  it("offers threshold choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onMinDurationMsChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { duration_ms: 2000 })], { onMinDurationMsChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="最小耗时：全部耗时"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部耗时", "≥ 1 秒", "≥ 5 秒", "≥ 30 秒"]);
      await act(async () => { options[1].click(); });
      expect(onMinDurationMsChange).toHaveBeenCalledWith(1000);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { duration_ms: 2000 })], {
        minDurationMs: 5000,
        onMinDurationMsChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("耗时 ≥ 5.00s");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除最小耗时筛选"]')!;
      expect(chip.textContent).toBe("耗时 ≥ 5.00s ×");
      await act(async () => { chip.click(); });
      expect(onMinDurationMsChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const customRoot = createRoot(third);
    try {
      await act(async () => { customRoot.render(<LogsPage {...logsProps([log("row-3")], {
        minDurationMs: 1500,
        onMinDurationMsChange
      })} />); });
      const customTrigger = third.querySelector<HTMLButtonElement>('button[aria-label="最小耗时：≥ 1.50s"]')!;
      expect(customTrigger).not.toBeNull();
      await act(async () => { customTrigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部耗时", "≥ 1 秒", "≥ 5 秒", "≥ 30 秒", "≥ 1.50s"]);
    } finally {
      await act(async () => customRoot.unmount());
    }
  });
});

describe("maximum duration filter", () => {
  it("matches faster requests in live merges, excluding the upper bound itself", () => {
    const filtered = (entry: RequestLogEntry, maxDurationMs: number) =>
      mergeLiveLogPage(emptyLogPage(10), entry, { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", maxDurationMs }, "insert");
    expect(filtered(log("fast", { duration_ms: 999 }), 1000).logs.map((entry) => entry.request_id)).toEqual(["fast"]);
    expect(filtered(log("boundary", { duration_ms: 1000 }), 1000).logs).toEqual([]);
    expect(filtered(log("slow", { duration_ms: 1500 }), 1000).logs).toEqual([]);
    const ranged = (entry: RequestLogEntry) =>
      mergeLiveLogPage(emptyLogPage(10), entry, { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", minDurationMs: 1000, maxDurationMs: 3000 }, "insert");
    expect(ranged(log("in-range", { duration_ms: 1000 })).logs.map((entry) => entry.request_id)).toEqual(["in-range"]);
    expect(ranged(log("at-max", { duration_ms: 3000 })).logs).toEqual([]);
    expect(ranged(log("below-min", { duration_ms: 999 })).logs).toEqual([]);
  });

  it("offers upper-bound choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onMaxDurationMsChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { duration_ms: 50 })], { onMaxDurationMsChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="最大耗时：全部耗时"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部耗时", "< 100ms", "< 1 秒", "< 5 秒"]);
      await act(async () => { options[1].click(); });
      expect(onMaxDurationMsChange).toHaveBeenCalledWith(100);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { duration_ms: 50 })], {
        maxDurationMs: 1000,
        onMaxDurationMsChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("耗时 < 1.00s");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除最大耗时筛选"]')!;
      expect(chip.textContent).toBe("耗时 < 1.00s ×");
      await act(async () => { chip.click(); });
      expect(onMaxDurationMsChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const customRoot = createRoot(third);
    try {
      await act(async () => { customRoot.render(<LogsPage {...logsProps([log("row-3")], {
        maxDurationMs: 300,
        onMaxDurationMsChange
      })} />); });
      const customTrigger = third.querySelector<HTMLButtonElement>('button[aria-label="最大耗时：< 300ms"]')!;
      expect(customTrigger).not.toBeNull();
      await act(async () => { customTrigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部耗时", "< 100ms", "< 1 秒", "< 5 秒", "< 300ms"]);
    } finally {
      await act(async () => customRoot.unmount());
    }
  });
});
