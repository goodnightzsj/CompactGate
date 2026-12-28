// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER, emptyLogPage, fetchLogPage, mergeLiveLogPage, replayLiveLogEvents } from "../src/ui/logs/log-utils.js";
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

// mergeLiveLogPage / replayLiveLogEvents positional slots before the two
// post-first-token thresholds: route, status, host, search, operation,
// drilldown, responseModel, keyName, minDuration, maxDuration, outcome,
// endpoint, statusCode, errorSummary, minFirstToken, maxFirstToken.
const LIVE_ARGS = [
  "all", "all", ALL_HOSTS_FILTER, "", "insert",
  undefined, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined
] as const;

describe("minimum post-first-token latency filter", () => {
  it("matches slow tails in live merges, including the threshold and excluding invalid tails", () => {
    const filtered = (entry: RequestLogEntry, minPostFirstTokenMs: number) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, minPostFirstTokenMs);
    expect(filtered(log("slow", { duration_ms: 1500, first_token_ms: 500 }), 1000).logs.map((entry) => entry.request_id)).toEqual(["slow"]);
    expect(filtered(log("boundary", { duration_ms: 2000, first_token_ms: 1000 }), 1000).logs.map((entry) => entry.request_id)).toEqual(["boundary"]);
    expect(filtered(log("fast", { duration_ms: 1999, first_token_ms: 1000 }), 1000).logs).toEqual([]);
    expect(filtered(log("missing", { duration_ms: 5000, first_token_ms: null }), 1000).logs).toEqual([]);
    expect(filtered(log("short", { duration_ms: 100, first_token_ms: 300 }), 1000).logs).toEqual([]);
  });

  it("offers threshold choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onMinPostFirstTokenMsChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { duration_ms: 3000, first_token_ms: 500 })], { onMinPostFirstTokenMsChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="最小首响应后耗时：全部首响应后耗时"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部首响应后耗时", "≥ 500ms", "≥ 1 秒", "≥ 3 秒", "≥ 10 秒"]);
      await act(async () => { options[2].click(); });
      expect(onMinPostFirstTokenMsChange).toHaveBeenCalledWith(1000);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { duration_ms: 3000, first_token_ms: 500 })], {
        minPostFirstTokenMs: 3000,
        onMinPostFirstTokenMsChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("首响应后耗时 ≥ 3.00s");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除最小首响应后耗时筛选"]')!;
      expect(chip.textContent).toBe("首响应后耗时 ≥ 3.00s ×");
      await act(async () => { chip.click(); });
      expect(onMinPostFirstTokenMsChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const customRoot = createRoot(third);
    try {
      await act(async () => { customRoot.render(<LogsPage {...logsProps([log("row-3")], {
        minPostFirstTokenMs: 1500,
        onMinPostFirstTokenMsChange
      })} />); });
      const customTrigger = third.querySelector<HTMLButtonElement>('button[aria-label="最小首响应后耗时：≥ 1.50s"]')!;
      expect(customTrigger).not.toBeNull();
      await act(async () => { customTrigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部首响应后耗时", "≥ 500ms", "≥ 1 秒", "≥ 3 秒", "≥ 10 秒", "≥ 1.50s"]);
    } finally {
      await act(async () => customRoot.unmount());
    }
  });
});

describe("maximum post-first-token latency filter", () => {
  it("matches faster tails in live merges, excluding the upper bound and invalid tails", () => {
    const filtered = (entry: RequestLogEntry, maxPostFirstTokenMs: number) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, undefined, maxPostFirstTokenMs);
    expect(filtered(log("fast", { duration_ms: 999, first_token_ms: 0 }), 1000).logs.map((entry) => entry.request_id)).toEqual(["fast"]);
    expect(filtered(log("boundary", { duration_ms: 2000, first_token_ms: 1000 }), 1000).logs).toEqual([]);
    expect(filtered(log("slow", { duration_ms: 1500, first_token_ms: 500 }), 1000).logs).toEqual([]);
    expect(filtered(log("missing", { duration_ms: 5000, first_token_ms: null }), 1000).logs).toEqual([]);
    expect(filtered(log("short", { duration_ms: 100, first_token_ms: 300 }), 1000).logs).toEqual([]);
    const ranged = (entry: RequestLogEntry) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, 1000, 3000);
    expect(ranged(log("in-range", { duration_ms: 2500, first_token_ms: 1000 })).logs.map((entry) => entry.request_id)).toEqual(["in-range"]);
    expect(ranged(log("at-max", { duration_ms: 3000, first_token_ms: 0 })).logs).toEqual([]);
    expect(ranged(log("below-min", { duration_ms: 1999, first_token_ms: 1000 })).logs).toEqual([]);
    expect(ranged(log("missing", { duration_ms: 5000, first_token_ms: null })).logs).toEqual([]);
  });

  it("offers upper-bound choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onMaxPostFirstTokenMsChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { duration_ms: 300, first_token_ms: 250 })], { onMaxPostFirstTokenMsChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="最大首响应后耗时：全部首响应后耗时"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部首响应后耗时", "< 100ms", "< 500ms", "< 1 秒", "< 3 秒"]);
      await act(async () => { options[2].click(); });
      expect(onMaxPostFirstTokenMsChange).toHaveBeenCalledWith(500);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { duration_ms: 300, first_token_ms: 250 })], {
        maxPostFirstTokenMs: 500,
        onMaxPostFirstTokenMsChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("首响应后耗时 < 500ms");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除最大首响应后耗时筛选"]')!;
      expect(chip.textContent).toBe("首响应后耗时 < 500ms ×");
      await act(async () => { chip.click(); });
      expect(onMaxPostFirstTokenMsChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const customRoot = createRoot(third);
    try {
      await act(async () => { customRoot.render(<LogsPage {...logsProps([log("row-3")], {
        maxPostFirstTokenMs: 1500,
        onMaxPostFirstTokenMsChange
      })} />); });
      const customTrigger = third.querySelector<HTMLButtonElement>('button[aria-label="最大首响应后耗时：< 1.50s"]')!;
      expect(customTrigger).not.toBeNull();
      await act(async () => { customTrigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部首响应后耗时", "< 100ms", "< 500ms", "< 1 秒", "< 3 秒", "< 1.50s"]);
    } finally {
      await act(async () => customRoot.unmount());
    }
  });
});

describe("post-first-token filter requests", () => {
  it("sends both thresholds to the logs API and replays them over live events", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(emptyLogPage(10))));
    await fetchLogPage({
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "",
      minPostFirstTokenMs: 1000, maxPostFirstTokenMs: 3000, limit: 10, offset: 0
    });
    const params = new URL(String(fetcher.mock.calls[0][0]), "http://localhost").searchParams;
    expect(params.get("min_post_first_token_ms")).toBe("1000");
    expect(params.get("max_post_first_token_ms")).toBe("3000");

    const replayed = replayLiveLogEvents(
      emptyLogPage(10),
      [
        { operation: "insert", entry: log("included", { duration_ms: 2000, first_token_ms: 500 }) },
        { operation: "insert", entry: log("too-short", { duration_ms: 1500, first_token_ms: 1000 }) },
        { operation: "insert", entry: log("missing", { duration_ms: 5000, first_token_ms: null }) }
      ],
      "all", "all", ALL_HOSTS_FILTER, "",
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, 1000
    );
    expect(replayed.logs.map((entry) => entry.request_id)).toEqual(["included"]);
  });
});
