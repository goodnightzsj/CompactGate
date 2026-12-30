import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DashboardPulse } from "../src/ui/dashboard/DashboardPulse.js";
import { LogDecisionTimeline } from "../src/ui/logs/LogDecisionTimeline.js";

it("renders decision events with stage labels, timing, details and failure tone", () => {
  const markup = renderToStaticMarkup(<LogDecisionTimeline trace={{
    version: 1,
    dropped_events: 1,
    events: [
      { seq: 1, at_ms: 2, stage: "route", outcome: "route_classified", summary: "路由 primary", detail: { route: "primary" } },
      { seq: 2, at_ms: 9, stage: "result", outcome: "failed", summary: "失败 502" }
    ]
  }} />);
  expect(markup).toContain("决策时间线");
  expect(markup).toContain("省略中间 1 步");
  expect(markup).toContain("路由 primary");
  expect(markup).toContain("2ms");
  expect(markup).toContain("is-failure");
  expect(markup).toContain('data-stage="route"');
  expect(markup).toContain("查看字段");
  expect(markup).toContain("primary");
});

it("shows an explicit empty state for legacy rows without a trace", () => {
  const markup = renderToStaticMarkup(<LogDecisionTimeline trace={null} />);
  expect(markup).toContain("未记录决策轨迹");
});

it("aggregates the recent pulse into 30 one-minute buckets", () => {
  const now = Date.now();
  const logs = [
    { time: new Date(now - 30_000).toISOString(), status: 200, route: "primary" },
    { time: new Date(now - 45_000).toISOString(), status: 502, route: "primary" },
    { time: new Date(now - 10 * 60_000).toISOString(), status: 200, route: "claude" }
  ] as never;
  const markup = renderToStaticMarkup(<DashboardPulse logs={logs} />);
  expect(markup).toContain("实时脉搏");
  expect(markup).toContain("<strong>3</strong> 请求");
  expect(markup).toContain("<strong>1</strong> 错误");
  expect(markup).toContain("66.7%");
  expect(markup.match(/class="pulse-bar(?: |")/g)?.length).toBe(30);
  expect(markup).toContain("最近 30 分钟 3 次请求，1 次错误");
  expect(markup).toContain('role="img"');
  expect(markup).not.toContain("is-clickable");
});
