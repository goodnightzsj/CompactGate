// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import {
  activeLogTimePreset,
  applyLogDateRange,
  applyLogTimePreset,
  LOG_TIME_PRESETS,
  logDrilldownDateInputs,
  logDrilldownRange
} from "../src/ui/logs/log-time-presets.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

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

describe("log time presets", () => {
  const preset = (id: string) => LOG_TIME_PRESETS.find((item) => item.id === id)!;

  it("anchors the window at now, keeps an exact model filter and drops calendar_tz", () => {
    const now = Date.parse("2026-12-27T12:00:00.000Z");
    const applied = applyLogTimePreset(
      { from: "2026-12-20T00:00:00.000Z", to: "2026-12-21T00:00:00.000Z", calendar_tz: "Asia/Shanghai", model: "gpt-test" },
      preset("1h"),
      now
    );
    expect(applied).toEqual({
      from: "2026-12-27T11:00:00.000Z",
      to: "2026-12-27T12:00:00.000Z",
      model: "gpt-test"
    });
    expect(applyLogTimePreset(undefined, preset("24h"), now)).toEqual({
      from: "2026-12-26T12:00:00.000Z",
      to: "2026-12-27T12:00:00.000Z"
    });
  });

  it("recognizes only calendar-free windows whose span equals a preset", () => {
    expect(activeLogTimePreset({ from: "2026-12-27T11:00:00.000Z", to: "2026-12-27T12:00:00.000Z" })).toBe("1h");
    expect(activeLogTimePreset({ from: "2026-12-27T11:00:00.000Z", to: "2026-12-27T12:00:00.000Z", calendar_tz: "UTC" })).toBeNull();
    expect(activeLogTimePreset({ from: "2026-12-27T10:00:00.000Z", to: "2026-12-27T12:00:00.000Z" })).toBeNull();
    expect(activeLogTimePreset(undefined)).toBeNull();
  });

  it("derives picker inputs and labels calendar drilldowns as inclusive local days", () => {
    const now = new Date(2026, 11, 28, 15, 30, 0);
    expect(logDrilldownDateInputs(undefined, now)).toEqual({ from: "2026-12-22", to: "2026-12-28" });
    const rolling = { from: new Date(2026, 11, 28, 11, 0).toISOString(), to: new Date(2026, 11, 28, 12, 0).toISOString() };
    expect(logDrilldownDateInputs(rolling, now)).toEqual({ from: "2026-12-28", to: "2026-12-28" });
    const calendar = { from: new Date(2026, 11, 20).toISOString(), to: new Date(2026, 11, 27).toISOString(), calendar_tz: "Asia/Shanghai" };
    expect(logDrilldownDateInputs(calendar, now)).toEqual({ from: "2026-12-20", to: "2026-12-26" });
    expect(logDrilldownRange(calendar)).toEqual({ label: "2026-12-20 → 2026-12-26", meta: "本地日历日 · 含首尾" });
    const rollingRange = logDrilldownRange(rolling);
    expect(rollingRange.meta).toBe("本地时间 · 含起点，不含终点");
    expect(rollingRange.label).toContain("→");
    expect(logDrilldownDateInputs({ from: "2026-12-28T12:00:00.000Z", to: "2026-12-27T12:00:00.000Z" }, now)).toEqual({ from: "2026-12-22", to: "2026-12-28" });
    expect(logDrilldownDateInputs({ from: "not-a-date", to: "also-bad" }, now)).toEqual({ from: "2026-12-22", to: "2026-12-28" });
  });

  it("applies inclusive local calendar days and keeps an exact model filter", () => {
    const range = applyLogDateRange(
      { from: "2026-12-27T11:00:00.000Z", to: "2026-12-27T12:00:00.000Z", model: "gpt-test" },
      "2026-12-26",
      "2026-12-27"
    );
    const from = new Date(range.from);
    const to = new Date(range.to);
    expect([from.getFullYear(), from.getMonth(), from.getDate(), from.getHours()]).toEqual([2026, 11, 26, 0]);
    expect([to.getFullYear(), to.getMonth(), to.getDate(), to.getHours()]).toEqual([2026, 11, 28, 0]);
    expect(range.calendar_tz).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(range.model).toBe("gpt-test");
    expect(applyLogDateRange({ from: "2026-12-27T11:00:00.000Z", to: "2026-12-27T12:00:00.000Z", model: null }, "2026-12-26", "2026-12-26")).toMatchObject({ model: null });
    expect(applyLogDateRange(undefined, "2026-12-26", "2026-12-26")).not.toHaveProperty("model");
    expect(() => applyLogDateRange(undefined, "2026-12-28", "2026-12-26")).toThrow("开始日期不能晚于结束日期。");
  });

  it("renders preset buttons, marks the active one and applies a window on click", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("scrollTo", noop);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));
    const onDrilldownChange = vi.fn();
    const activeRange = { from: "2026-12-27T11:00:00.000Z", to: "2026-12-27T12:00:00.000Z" };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([], { drilldown: activeRange, onDrilldownChange })} />); });
      const buttons = [...container.querySelectorAll<HTMLButtonElement>(".logs-time-preset")];
      expect(buttons.map((button) => button.textContent)).toEqual(["最近 15 分钟", "最近 1 小时", "最近 24 小时"]);
      expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
      await act(async () => { buttons[0].click(); });
      expect(onDrilldownChange).toHaveBeenCalledWith({
        from: "2026-12-27T11:45:00.000Z",
        to: "2026-12-27T12:00:00.000Z"
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders the date picker in the logs toolbar and applies calendar days from the popover", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("scrollTo", noop);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-28T12:00:00.000Z"));
    const onDrilldownChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([], { onDrilldownChange })} />); });
      const trigger = container.querySelector<HTMLButtonElement>(".usage-date-trigger")!;
      expect(trigger.textContent).toContain("选择日期");
      expect(trigger.classList.contains("is-active")).toBe(false);
      await act(async () => { trigger.click(); });
      const panel = document.body.querySelector<HTMLElement>(".usage-date-popover")!;
      expect(panel).not.toBeNull();
      const preset = [...panel.querySelectorAll<HTMLButtonElement>(".usage-date-presets button")]
        .find((button) => button.textContent === "近 7 天")!;
      await act(async () => { preset.click(); });
      const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "应用")!;
      await act(async () => { apply.click(); });
      expect(onDrilldownChange).toHaveBeenCalledWith({
        from: new Date(2026, 11, 22).toISOString(),
        to: new Date(2026, 11, 29).toISOString(),
        calendar_tz: Intl.DateTimeFormat().resolvedOptions().timeZone
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("highlights the picker and shows inclusive calendar days for a calendar drilldown", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("scrollTo", noop);
    const drilldown = {
      from: new Date(2026, 11, 20).toISOString(),
      to: new Date(2026, 11, 27).toISOString(),
      calendar_tz: "Asia/Shanghai",
      model: "gpt-a"
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([], { drilldown })} />); });
      const trigger = container.querySelector<HTMLButtonElement>(".usage-date-trigger")!;
      expect(trigger.classList.contains("is-active")).toBe(true);
      expect(trigger.textContent).toContain("2026/12/20 - 12/26");
      expect(container.textContent).toContain("2026-12-20 → 2026-12-26");
      expect(container.textContent).toContain("本地日历日 · 含首尾");
      expect(container.querySelectorAll(".logs-time-preset.is-active")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
