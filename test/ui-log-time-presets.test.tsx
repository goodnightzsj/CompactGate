// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import {
  activeLogTimePreset,
  applyLogTimePreset,
  LOG_TIME_PRESETS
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
});
