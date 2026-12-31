// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestLogEntry } from "../src/shared/types.js";
import { LogSamplesPage } from "../src/ui/logs/LogSamplesPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";

const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

function log(id: string, overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: id, sequence: 1, time: "2026-12-27T00:00:00Z", completed_at: "2026-12-27T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "gpt-a",
    target_model: "gpt-a", response_model: "gpt-a", status: 200, duration_ms: 10, first_token_ms: 5,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

function stubEnv() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
}

describe("log samples quick filters", () => {
  it("omits the quick filter bar when the page is rendered without filter handlers", async () => {
    stubEnv();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={[log("a")]} totalLogCount={1} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={noop} onLoadMore={noop} onBack={noop}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
        />
      ));
      expect(container.querySelector(".log-samples-filters")).toBeNull();
      expect(container.querySelector(".log-sample-scope")?.textContent).toContain("与请求日志共用筛选");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders quick filters with facet counts and forwards every control to the shared handlers", async () => {
    stubEnv();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));
    const onRouteFilterChange = vi.fn();
    const onStatusFilterChange = vi.fn();
    const onSearchFilterChange = vi.fn();
    const onResponseModelFilterChange = vi.fn();
    const onDrilldownChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={[log("a")]} totalLogCount={1} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={noop} onLoadMore={noop} onBack={noop}
          drilldown={{ from: "2026-12-27T11:00:00.000Z", to: "2026-12-27T12:00:00.000Z" }}
          routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          logCounts={{ all: 6, primary: 4, compact: 1, claude: 1 }}
          statusCounts={{ all: 6, normal: 5, error: 1 }}
          modelCounts={[{ model: "alpha", total: 4 }, { model: null, total: 1 }]}
          onRouteFilterChange={onRouteFilterChange}
          onStatusFilterChange={onStatusFilterChange}
          onSearchFilterChange={onSearchFilterChange}
          onResponseModelFilterChange={onResponseModelFilterChange}
          onDrilldownChange={onDrilldownChange}
        />
      ));
      expect(container.querySelector(".log-samples-filters")).not.toBeNull();

      const search = container.querySelector<HTMLInputElement>(".log-samples-filters .logs-search-input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "alpha");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(onSearchFilterChange).toHaveBeenLastCalledWith("alpha");

      const routeTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="通道：全部通道"]')!;
      await act(async () => { routeTrigger.click(); });
      let options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent))
        .toEqual(["全部通道", "Codex 主路由", "Compact 压缩", "Claude 路由"]);
      expect(options.map((option) => option.querySelector(".custom-select-count")?.textContent))
        .toEqual(["6", "4", "1", "1"]);
      await act(async () => { options[2].click(); });
      expect(onRouteFilterChange).toHaveBeenLastCalledWith("compact");

      const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="状态：全部"]')!;
      await act(async () => { statusTrigger.click(); });
      options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent))
        .toEqual(["全部", "正常", "错误"]);
      await act(async () => { options[1].click(); });
      expect(onStatusFilterChange).toHaveBeenLastCalledWith("normal");

      const modelTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="响应模型：全部响应模型"]')!;
      await act(async () => { modelTrigger.click(); });
      options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent))
        .toEqual(["全部响应模型", "alpha", "未识别模型"]);
      expect(options.map((option) => option.querySelector(".custom-select-count")?.textContent))
        .toEqual(["5", "4", "1"]);
      await act(async () => { options[2].click(); });
      expect(onResponseModelFilterChange).toHaveBeenLastCalledWith(null);

      const presets = [...container.querySelectorAll<HTMLButtonElement>(".log-samples-filters .logs-time-preset")];
      expect(presets.map((button) => button.textContent)).toEqual(["最近 15 分钟", "最近 1 小时", "最近 24 小时"]);
      expect(presets.map((button) => button.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
      await act(async () => { presets[0].click(); });
      expect(onDrilldownChange).toHaveBeenLastCalledWith({
        from: "2026-12-27T11:45:00.000Z",
        to: "2026-12-27T12:00:00.000Z"
      });

      const picker = container.querySelector<HTMLButtonElement>(".log-samples-filters .usage-date-trigger")!;
      expect(picker.textContent).toContain("选择日期");
      await act(async () => { picker.click(); });
      const panel = document.body.querySelector<HTMLElement>(".usage-date-popover")!;
      expect(panel).not.toBeNull();
      const preset = [...panel.querySelectorAll<HTMLButtonElement>(".usage-date-presets button")]
        .find((button) => button.textContent === "今天")!;
      await act(async () => { preset.click(); });
      const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "应用")!;
      await act(async () => { apply.click(); });
      expect(onDrilldownChange).toHaveBeenLastCalledWith({
        from: new Date(2026, 11, 27).toISOString(),
        to: new Date(2026, 11, 28).toISOString(),
        calendar_tz: Intl.DateTimeFormat().resolvedOptions().timeZone
      });

      const errorToggle = container.querySelector<HTMLButtonElement>(".log-samples-filters .log-error-filter")!;
      expect(errorToggle.textContent).toContain("只看错误");
      await act(async () => { errorToggle.click(); });
      expect(onStatusFilterChange).toHaveBeenLastCalledWith("error");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("reflects active route, error and model filters in the quick bar", async () => {
    stubEnv();
    const onStatusFilterChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={[log("a", { status: 502, error_summary: "upstream 502" })]} totalLogCount={1} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={noop} onLoadMore={noop} onBack={noop}
          drilldown={undefined}
          routeFilter="claude" statusFilter="error" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          responseModelFilter="alpha"
          logCounts={{ all: 3, primary: 1, compact: 0, claude: 2 }}
          statusCounts={{ all: 3, normal: 2, error: 1 }}
          modelCounts={[{ model: "alpha", total: 3 }]}
          onStatusFilterChange={onStatusFilterChange}
          onDrilldownChange={noop}
        />
      ));
      expect(container.querySelector('button[aria-label="通道：Claude 路由"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="状态：错误"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="响应模型：alpha"]')).not.toBeNull();
      const errorToggle = container.querySelector<HTMLButtonElement>(".log-samples-filters .log-error-filter")!;
      expect(errorToggle.classList.contains("is-active")).toBe(true);
      expect(errorToggle.getAttribute("aria-pressed")).toBe("true");
      expect(errorToggle.textContent).toContain("全部状态");
      await act(async () => { errorToggle.click(); });
      expect(onStatusFilterChange).toHaveBeenLastCalledWith("all");
      expect(container.querySelector(".log-sample-scope")?.textContent).toContain("响应模型：alpha");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
