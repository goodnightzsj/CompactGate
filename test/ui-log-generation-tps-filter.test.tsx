// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER, emptyLogPage, fetchLogPage, mergeLiveLogPage, replayLiveLogEvents } from "../src/ui/logs/log-utils.js";
import type { GenerationSample, RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

function sample(outputTokens: number, durationMs: number): GenerationSample {
  return { first_output_ms: 10, duration_ms: durationMs, output_tokens: outputTokens };
}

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
    capture_path: null, capture_status: "none", decision_trace: null, generation_sample: null,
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
// generation-speed thresholds: route, status, host, search, operation,
// drilldown, responseModel, keyName, minDuration, maxDuration, outcome,
// endpoint, statusCode, errorSummary, minFirstToken, maxFirstToken,
// minPostFirstToken, maxPostFirstToken.
const LIVE_ARGS = [
  "all", "all", ALL_HOSTS_FILTER, "", "insert",
  undefined, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined
] as const;

describe("minimum generation speed filter", () => {
  it("matches slower generation in live merges, including the threshold and excluding missing or invalid samples", () => {
    const filtered = (entry: RequestLogEntry, minGenerationTps: number) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, minGenerationTps);
    expect(filtered(log("slow", { generation_sample: sample(100, 1000) }), 100).logs.map((entry) => entry.request_id)).toEqual(["slow"]);
    expect(filtered(log("fast", { generation_sample: sample(99, 1000) }), 100).logs).toEqual([]);
    expect(filtered(log("missing", { generation_sample: null }), 100).logs).toEqual([]);
    expect(filtered(log("short", { generation_sample: sample(100, 50) }), 100).logs).toEqual([]);
  });

  it("offers threshold choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onMinGenerationTpsChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { generation_sample: sample(200, 1000) })], { onMinGenerationTpsChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="最小生成速度：全部生成速度"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部生成速度", "≥ 10 tok/s", "≥ 30 tok/s", "≥ 60 tok/s", "≥ 120 tok/s"]);
      await act(async () => { options[2].click(); });
      expect(onMinGenerationTpsChange).toHaveBeenCalledWith(30);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { generation_sample: sample(200, 1000) })], {
        minGenerationTps: 60,
        onMinGenerationTpsChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("生成速度 ≥ 60 tok/s");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除最小生成速度筛选"]')!;
      expect(chip.textContent).toBe("生成速度 ≥ 60 tok/s ×");
      await act(async () => { chip.click(); });
      expect(onMinGenerationTpsChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const customRoot = createRoot(third);
    try {
      await act(async () => { customRoot.render(<LogsPage {...logsProps([log("row-3")], {
        minGenerationTps: 45,
        onMinGenerationTpsChange
      })} />); });
      const customTrigger = third.querySelector<HTMLButtonElement>('button[aria-label="最小生成速度：≥ 45 tok/s"]')!;
      expect(customTrigger).not.toBeNull();
      await act(async () => { customTrigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部生成速度", "≥ 10 tok/s", "≥ 30 tok/s", "≥ 60 tok/s", "≥ 120 tok/s", "≥ 45 tok/s"]);
    } finally {
      await act(async () => customRoot.unmount());
    }
  });
});

describe("maximum generation speed filter", () => {
  it("matches slower generation in live merges, excluding the upper bound and missing or invalid samples", () => {
    const filtered = (entry: RequestLogEntry, maxGenerationTps: number) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, undefined, maxGenerationTps);
    expect(filtered(log("slow", { generation_sample: sample(50, 1000) }), 100).logs.map((entry) => entry.request_id)).toEqual(["slow"]);
    expect(filtered(log("boundary", { generation_sample: sample(100, 1000) }), 100).logs).toEqual([]);
    expect(filtered(log("fast", { generation_sample: sample(150, 1000) }), 100).logs).toEqual([]);
    expect(filtered(log("missing", { generation_sample: null }), 100).logs).toEqual([]);
    expect(filtered(log("short", { generation_sample: sample(50, 50) }), 100).logs).toEqual([]);
    const ranged = (entry: RequestLogEntry) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, 50, 100);
    expect(ranged(log("in-range", { generation_sample: sample(50, 1000) })).logs.map((entry) => entry.request_id)).toEqual(["in-range"]);
    expect(ranged(log("at-max", { generation_sample: sample(100, 1000) })).logs).toEqual([]);
    expect(ranged(log("below-min", { generation_sample: sample(20, 1000) })).logs).toEqual([]);
    expect(ranged(log("missing", { generation_sample: null })).logs).toEqual([]);
  });

  it("offers upper-bound choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onMaxGenerationTpsChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { generation_sample: sample(50, 1000) })], { onMaxGenerationTpsChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="最大生成速度：全部生成速度"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部生成速度", "< 10 tok/s", "< 30 tok/s", "< 60 tok/s", "< 120 tok/s"]);
      await act(async () => { options[3].click(); });
      expect(onMaxGenerationTpsChange).toHaveBeenCalledWith(60);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { generation_sample: sample(50, 1000) })], {
        maxGenerationTps: 60,
        onMaxGenerationTpsChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("生成速度 < 60 tok/s");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除最大生成速度筛选"]')!;
      expect(chip.textContent).toBe("生成速度 < 60 tok/s ×");
      await act(async () => { chip.click(); });
      expect(onMaxGenerationTpsChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const customRoot = createRoot(third);
    try {
      await act(async () => { customRoot.render(<LogsPage {...logsProps([log("row-3")], {
        maxGenerationTps: 45,
        onMaxGenerationTpsChange
      })} />); });
      const customTrigger = third.querySelector<HTMLButtonElement>('button[aria-label="最大生成速度：< 45 tok/s"]')!;
      expect(customTrigger).not.toBeNull();
      await act(async () => { customTrigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual(["全部生成速度", "< 10 tok/s", "< 30 tok/s", "< 60 tok/s", "< 120 tok/s", "< 45 tok/s"]);
    } finally {
      await act(async () => customRoot.unmount());
    }
  });
});

describe("generation speed filter requests", () => {
  it("sends both thresholds to the logs API and replays them over live events", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(emptyLogPage(10))));
    await fetchLogPage({
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "",
      minGenerationTps: 50, maxGenerationTps: 120, limit: 10, offset: 0
    });
    const params = new URL(String(fetcher.mock.calls[0][0]), "http://localhost").searchParams;
    expect(params.get("min_generation_tps")).toBe("50");
    expect(params.get("max_generation_tps")).toBe("120");

    const replayed = replayLiveLogEvents(
      emptyLogPage(10),
      [
        { operation: "insert", entry: log("included", { generation_sample: sample(100, 1000) }) },
        { operation: "insert", entry: log("too-fast", { generation_sample: sample(200, 1000) }) },
        { operation: "insert", entry: log("too-slow", { generation_sample: sample(20, 1000) }) },
        { operation: "insert", entry: log("missing", { generation_sample: null }) }
      ],
      "all", "all", ALL_HOSTS_FILTER, "",
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, 50, 120
    );
    expect(replayed.logs.map((entry) => entry.request_id)).toEqual(["included"]);
  });
});
