import { afterEach, describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("../src/ui/analytics/AnalyticsDashboardPage.js", () => { loaded.push("analytics"); return { AnalyticsDashboardPage: () => null }; });
vi.mock("../src/ui/analytics/UsageAnalyticsPage.js", () => { loaded.push("usage"); return { UsageAnalyticsPage: () => null }; });
vi.mock("../src/ui/health/HealthPage.js", () => { loaded.push("health"); return { HealthPage: () => null }; });
vi.mock("../src/ui/logs/LogsPage.js", () => { loaded.push("logs"); return { LogsPage: () => null }; });
vi.mock("../src/ui/logs/LogSamplesPage.js", () => { loaded.push("samples"); return { LogSamplesPage: () => null }; });
vi.mock("../src/ui/routes/RoutesPage.js", () => { loaded.push("routes"); return { RoutesPage: () => null }; });
vi.mock("../src/ui/config/ConfigPage.js", () => { loaded.push("config"); return { ConfigPage: () => null }; });

import { preloadStudioPagesWhenIdle } from "../src/ui/app/studio-page-chunks.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("studio page preload", () => {
  it("warms every lazy page chunk when the browser reports idle", async () => {
    const requestIdleCallback = vi.fn((_callback: () => void, _options?: { timeout: number }) => 7);
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal("requestIdleCallback", requestIdleCallback);
    vi.stubGlobal("cancelIdleCallback", cancelIdleCallback);

    const cancel = preloadStudioPagesWhenIdle();
    expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 2000 });
    expect(loaded).toEqual([]);
    cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(7);

    const idleCallback = requestIdleCallback.mock.calls[0][0];
    idleCallback();
    await vi.waitFor(() => {
      expect([...loaded].sort()).toEqual(["analytics", "config", "health", "logs", "routes", "samples", "usage"]);
    });
  });

  it("falls back to a short timer when idle callbacks are unavailable", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const cancel = preloadStudioPagesWhenIdle();
    expect(vi.getTimerCount()).toBe(1);
    cancel();
    expect(vi.getTimerCount()).toBe(0);
  });
});
