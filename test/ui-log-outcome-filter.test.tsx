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

describe("stream outcome filter", () => {
  it("matches the exact stream outcome in live merges, including unrecorded rows", () => {
    const filtered = (entry: RequestLogEntry, outcome: RequestLogEntry["stream_outcome"] | null) =>
      mergeLiveLogPage(emptyLogPage(10), entry, "all", "all", ALL_HOSTS_FILTER, "", "insert", undefined, undefined, undefined, undefined, undefined, outcome);
    expect(filtered(log("match", { stream_outcome: "timeout" }), "timeout").logs.map((entry) => entry.request_id)).toEqual(["match"]);
    expect(filtered(log("other", { stream_outcome: "success" }), "timeout").logs).toEqual([]);
    const unrecorded = log("unrecorded", { stream_outcome: null });
    expect(filtered(unrecorded, null).logs.map((entry) => entry.request_id)).toEqual(["unrecorded"]);
    expect(filtered(unrecorded, "success").logs).toEqual([]);
  });

  it("offers outcome choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onOutcomeFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1", { stream_outcome: "timeout" })], { onOutcomeFilterChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="结果：全部结果"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual([
        "全部结果", "成功", "上游 HTTP 错误", "上游流错误", "上游流未完成", "客户端取消", "终态后取消", "超时", "上游请求错误", "未记录结果"
      ]);
      await act(async () => { options[7].click(); });
      expect(onOutcomeFilterChange).toHaveBeenCalledWith("timeout");
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => { filteredRoot.render(<LogsPage {...logsProps([log("row-2", { stream_outcome: "timeout" })], {
        outcomeFilter: "timeout",
        onOutcomeFilterChange
      })} />); });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("结果：超时");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除结果筛选"]')!;
      expect(chip.textContent).toBe("结果：超时 ×");
      await act(async () => { chip.click(); });
      expect(onOutcomeFilterChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const unrecordedRoot = createRoot(third);
    try {
      await act(async () => { unrecordedRoot.render(<LogsPage {...logsProps([log("row-3", { stream_outcome: null })], {
        outcomeFilter: null,
        onOutcomeFilterChange
      })} />); });
      expect(third.querySelector(".logs-filter-options summary")?.textContent).toContain("结果：未记录结果");
      const chip = third.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除结果筛选"]')!;
      expect(chip.textContent).toBe("结果：未记录结果 ×");
      await act(async () => { third.querySelector<HTMLElement>("tr.log-row")!.click(); });
      const button = third.querySelector<HTMLButtonElement>(".log-detail-filter-outcome")!;
      expect(button).not.toBeNull();
      expect(button.getAttribute("aria-label")).toBe("筛选同结果 未记录结果");
      await act(async () => { button.click(); });
      expect(onOutcomeFilterChange).toHaveBeenLastCalledWith(null);
    } finally {
      await act(async () => unrecordedRoot.unmount());
    }
  });
});
