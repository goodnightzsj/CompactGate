// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { DashboardLiveRequests } from "../src/ui/dashboard/DashboardLiveRequests.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("renders a loading placeholder before the first poll", () => {
  const markup = renderToStaticMarkup(<DashboardLiveRequests />);
  expect(markup).toContain("在途请求");
  expect(markup).toContain("正在读取在途请求");
});

it("polls /api/live, shows in-flight rows and clears them when idle", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const payloads = [
    {
      requests: [{
        request_id: "r1",
        method: "POST",
        path: "/v1/responses",
        started_at: "2026-12-27T00:00:00.000Z",
        route: "primary",
        profile_id: "codex-main",
        upstream_host: "api.example.test",
        phase: "upstream",
        attempt: 2,
        elapsed_ms: 1500
      }]
    },
    { requests: [] }
  ];
  let call = 0;
  const fetchMock = vi.fn(async () => new Response(
    JSON.stringify(payloads[Math.min(call++, payloads.length - 1)]),
    { status: 200, headers: { "content-type": "application/json" } }
  ));
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<DashboardLiveRequests />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledWith("/api/live", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(container.textContent).toContain("POST /v1/responses");
    expect(container.textContent).toContain("普通");
    expect(container.textContent).toContain("codex-main");
    expect(container.textContent).toContain("api.example.test");
    expect(container.textContent).toContain("1.50s");
    expect(container.textContent).toContain("等待上游 · 第 2 次尝试");
    expect(container.textContent).toContain("1 正在处理");

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("当前没有正在处理的代理请求");
    expect(container.textContent).toContain("0 正在处理");
  } finally {
    await act(async () => root.unmount());
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the panel readable when the live endpoint fails", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("synthetic offline"); }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<DashboardLiveRequests />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(container.textContent).toContain("刷新失败");
    expect(container.textContent).toContain("无法读取在途请求：synthetic offline");
  } finally {
    await act(async () => root.unmount());
  }
});
