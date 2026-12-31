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

describe("log response model facet", () => {
  it("increments the model facet on live merges without letting the model filter hide other models", () => {
    const alpha = mergeLiveLogPage(
      emptyLogPage(10), log("m-1", { response_model: "alpha", response_model_source: "upstream" }),
      "all", "all", ALL_HOSTS_FILTER, "", "insert"
    );
    expect(alpha.model_counts).toEqual([{ model: "alpha", total: 1 }]);

    const fallback = mergeLiveLogPage(
      alpha, log("m-2", { sequence: 6, response_model: null, response_model_source: "target_fallback", target_model: "alpha" }),
      "all", "all", ALL_HOSTS_FILTER, "", "insert"
    );
    expect(fallback.model_counts).toEqual([{ model: "alpha", total: 2 }]);

    const duplicate = mergeLiveLogPage(
      fallback, log("m-2", { sequence: 6, response_model: null, response_model_source: "target_fallback", target_model: "alpha" }),
      "all", "all", ALL_HOSTS_FILTER, "", "insert"
    );
    expect(duplicate.model_counts).toEqual([{ model: "alpha", total: 2 }]);

    // Filtering to alpha keeps the beta row out of the list but still counted in the facet.
    const scoped = mergeLiveLogPage(
      fallback, log("m-3", { sequence: 7, response_model: "beta", response_model_source: "upstream" }),
      "all", "all", ALL_HOSTS_FILTER, "", "insert", undefined, "alpha"
    );
    expect(scoped.total).toBe(2);
    expect(scoped.logs.map((entry) => entry.request_id)).toEqual(["m-2", "m-1"]);
    expect(scoped.model_counts).toEqual([{ model: "alpha", total: 2 }, { model: "beta", total: 1 }]);

    // A drilldown model filter is excluded from the facet for the same reason.
    const drilldown = mergeLiveLogPage(
      fallback, log("m-4", { sequence: 8, response_model: "beta", response_model_source: "upstream" }),
      "all", "all", ALL_HOSTS_FILTER, "", "insert", {
        from: "2026-12-27T00:00:00Z", to: "2026-12-29T00:00:00Z", model: "alpha"
      }
    );
    expect(drilldown.total).toBe(2);
    expect(drilldown.model_counts).toEqual([{ model: "alpha", total: 2 }, { model: "beta", total: 1 }]);

    const unknown = mergeLiveLogPage(
      fallback, log("m-5", { sequence: 9, response_model: null, response_model_source: "unavailable" }),
      "all", "all", ALL_HOSTS_FILTER, "", "insert"
    );
    expect(unknown.model_counts).toEqual([{ model: "alpha", total: 2 }, { model: null, total: 1 }]);
  });

  it("offers response model choices with counts, applies them and keeps an absent selection visible", async () => {
    stubEnv();
    const onResponseModelFilterChange = vi.fn();
    const modelCounts = [{ model: "alpha", total: 3 }, { model: "beta", total: 2 }, { model: null, total: 1 }];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1")], { modelCounts, onResponseModelFilterChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="响应模型：全部响应模型"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent))
        .toEqual(["全部响应模型", "alpha", "beta", "未识别模型"]);
      expect(options.map((option) => option.querySelector(".custom-select-count")?.textContent))
        .toEqual(["6", "3", "2", "1"]);
      await act(async () => { options[1].click(); });
      expect(onResponseModelFilterChange).toHaveBeenLastCalledWith("alpha");

      await act(async () => { trigger.click(); });
      const reopened = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      await act(async () => { reopened[3].click(); });
      expect(onResponseModelFilterChange).toHaveBeenLastCalledWith(null);

      await act(async () => { trigger.click(); });
      const again = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      await act(async () => { again[0].click(); });
      expect(onResponseModelFilterChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { response_model: "alpha" })], {
        modelCounts,
        responseModelFilter: "alpha",
        onResponseModelFilterChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("响应模型：alpha");
      expect(second.querySelector('button[aria-label="响应模型：alpha"]')).not.toBeNull();
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除响应模型筛选"]')!;
      expect(chip.textContent).toBe("响应模型：alpha ×");
      await act(async () => { chip.click(); });
      expect(onResponseModelFilterChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const absentRoot = createRoot(third);
    try {
      await act(async () => { absentRoot.render(<LogsPage {...logsProps([log("row-3")], {
        modelCounts,
        responseModelFilter: "gamma",
        onResponseModelFilterChange
      })} />); });
      const trigger = third.querySelector<HTMLButtonElement>('button[aria-label="响应模型：gamma"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const option = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")]
        .find((item) => item.querySelector("strong")?.textContent === "gamma")!;
      expect(option).toBeDefined();
      expect(option.querySelector("small")?.textContent).toBe("当前范围未出现");
    } finally {
      await act(async () => absentRoot.unmount());
    }

    const fourth = document.createElement("div");
    document.body.append(fourth);
    const unknownRoot = createRoot(fourth);
    try {
      await act(async () => { unknownRoot.render(<LogsPage {...logsProps([log("row-4")], {
        modelCounts,
        responseModelFilter: null,
        onResponseModelFilterChange
      })} />); });
      expect(fourth.querySelector('button[aria-label="响应模型：未识别模型"]')).not.toBeNull();
    } finally {
      await act(async () => unknownRoot.unmount());
    }
  });
});
