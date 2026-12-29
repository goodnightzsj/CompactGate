// @vitest-environment jsdom
import { useRef, useState } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { HealthResponse } from "../src/shared/types.js";
import { useHealthRefresh } from "../src/ui/hooks/useHealthRefresh.js";
import { HealthPage } from "../src/ui/health/HealthPage.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const applyResult = () => undefined;

it("pauses automatic polling, keeps manual refresh and refreshes on resume", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let requests = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/health") {
      requests += 1;
      return Response.json({ time: `t${requests}` });
    }
    throw new Error(`Unexpected request ${url}`);
  }));
  let refresh!: ReturnType<typeof useHealthRefresh>;
  function Harness() {
    const [health, setHealth] = useState<HealthResponse | null>(null);
    const healthRevision = useRef(0);
    const [pageErrorRevision] = useState(0);
    refresh = useHealthRefresh({
      enabled: true,
      health,
      healthRevision,
      pageErrorRevision,
      setHealth,
      applyHealthRefreshResult: applyResult
    });
    return <output>{health?.time ?? ""}</output>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    expect(requests).toBe(0);

    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(requests).toBe(1);
    expect(container.textContent).toBe("t1");

    await act(async () => { refresh.toggleAutoRefresh(); });
    expect(refresh.autoRefreshPaused).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(requests).toBe(1);

    await act(async () => { await refresh.refreshHealth(); });
    expect(requests).toBe(2);
    expect(container.textContent).toBe("t2");

    await act(async () => {
      refresh.toggleAutoRefresh();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(refresh.autoRefreshPaused).toBe(false);
    expect(requests).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(requests).toBe(4);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders the auto-refresh toggle with pressed state and invokes the callback", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onToggle = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <HealthPage
        health={null}
        error={null}
        isRefreshing={false}
        autoRefreshPaused
        onToggleAutoRefresh={onToggle}
        onRefresh={() => undefined}
        onConfigure={() => undefined}
      />
    ));
    const button = container.querySelector<HTMLButtonElement>(".health-auto-refresh")!;
    expect(button.textContent).toBe("恢复自动刷新");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.className).toContain("is-paused");
    expect(container.querySelector(".health-hero")?.textContent).toContain("已暂停自动刷新");
    await act(async () => button.click());
    expect(onToggle).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});
