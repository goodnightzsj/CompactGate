// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RequestLogEntry } from "../src/shared/types.js";
import { DashboardPulse } from "../src/ui/dashboard/DashboardPulse.js";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("opens logs for the selected one-minute pulse bucket", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.parse("2026-12-30T12:00:30.000Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const logs = [
    { time: new Date(now - 30_000).toISOString(), status: 200, route: "primary" },
    { time: new Date(now - 45_000).toISOString(), status: 502, route: "primary" },
    { time: new Date(now - 10 * 60_000).toISOString(), status: 200, route: "claude" }
  ] as unknown as RequestLogEntry[];
  const onOpenLogs = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<DashboardPulse logs={logs} onOpenLogs={onOpenLogs} />));
    expect(container.querySelector(".dashboard-pulse-chart")?.getAttribute("role")).toBe("group");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".pulse-bar.is-clickable")];
    expect(buttons).toHaveLength(2);

    const recent = buttons.find((button) => button.getAttribute("aria-label")?.includes("刚刚"))!;
    expect(recent.getAttribute("aria-label")).toBe("查看 刚刚（2 请求，1 错误）的日志");
    expect(recent.getAttribute("title")).toBe("刚刚：2 请求，1 错误。点击查看该分钟日志");
    await act(async () => { recent.click(); });
    expect(onOpenLogs).toHaveBeenLastCalledWith({
      from: new Date(now - 60_000).toISOString(),
      to: new Date(now).toISOString()
    });

    const tenMinutesAgo = buttons.find((button) => button.getAttribute("aria-label")?.includes("10 分钟前"))!;
    expect(tenMinutesAgo.getAttribute("aria-label")).toBe("查看 10 分钟前（1 请求，0 错误）的日志");
    await act(async () => { tenMinutesAgo.click(); });
    expect(onOpenLogs).toHaveBeenLastCalledWith({
      from: new Date(now - 11 * 60_000).toISOString(),
      to: new Date(now - 10 * 60_000).toISOString()
    });
  } finally {
    await act(async () => root.unmount());
  }
});
