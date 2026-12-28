import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnalyticsSceneTrendChart } from "../src/ui/analytics/AnalyticsSceneTrend.js";
import type { SceneTrendBucket } from "../src/ui/analytics/analytics-data.js";

function buckets(): SceneTrendBucket[] {
  return [
    {
      key: "2026-08-07T00:00:00.000Z",
      label: "08/07 08时",
      total: 3,
      series: [
        { scene: "default", requests: 2, error_requests: 1 },
        { scene: "background", requests: 1, error_requests: 0 }
      ]
    },
    {
      key: "2026-08-07T01:00:00.000Z",
      label: "08/07 09时",
      total: 2,
      series: [{ scene: "background", requests: 2, error_requests: 0 }]
    },
    { key: "2026-08-07T02:00:00.000Z", label: "08/07 10时", total: 0, series: [] }
  ];
}

describe("Claude scene trend chart", () => {
  it("renders stacked scene bars with legend, readout, aria summary and table view", () => {
    const markup = renderToStaticMarkup(createElement(AnalyticsSceneTrendChart, {
      buckets: buckets(),
      granularity: "hour"
    }));
    expect(markup).toContain('aria-label="Claude 场景趋势（按小时）：共 5 请求，1 错误；默认对话 2、后台任务 3"');
    expect(markup).toContain("analytics-scene-legend-item scene-default");
    expect(markup).toContain("analytics-scene-legend-item scene-background");
    expect(markup).toContain("默认对话");
    expect(markup).toContain("后台任务");
    expect(markup).toContain("analytics-scene-segment scene-default");
    expect(markup).toContain("analytics-scene-segment scene-background");
    expect(markup).not.toContain("scene-web_search");
    expect(markup).toContain("查看数据表");
    expect(markup).toContain("08/07 08时");
    expect(markup).toContain("合计");
    expect(markup).toContain('aria-label="Claude 场景趋势时段"');
    expect(markup).toContain("08/07 10时：无 Claude 场景请求");
    // The readout defaults to the latest bucket that actually has requests.
    expect(markup).toContain("08/07 09时：合计 2 请求，0 错误；后台任务 2");
    expect(markup).not.toContain("查看该时段日志");
    expect(markup).not.toContain("is-clickable");
  });

  it("renders scene legend buttons, clickable segments and a period drilldown when handlers are provided", () => {
    const markup = renderToStaticMarkup(createElement(AnalyticsSceneTrendChart, {
      buckets: buckets(),
      granularity: "hour",
      onOpenSceneLogs: () => undefined,
      onOpenBucketLogs: () => undefined,
      onOpenPeriodLogs: () => undefined
    }));
    expect(markup).toContain('aria-label="查看 默认对话 趋势日志"');
    expect(markup).toContain('aria-label="查看 后台任务 趋势日志"');
    expect(markup).toContain("analytics-scene-segment scene-default is-clickable");
    expect(markup).toContain("。点击柱段查看该场景日志");
    expect(markup).toContain('aria-label="查看 08/07 09时 的 Claude 请求日志"');
    expect(markup).toContain("查看该时段日志");
  });

  it("renders an empty state when no scene requests are in range", () => {
    const markup = renderToStaticMarkup(createElement(AnalyticsSceneTrendChart, {
      buckets: [{ key: "2026-08-07T00:00:00.000Z", label: "08/07 08时", total: 0, series: [] }],
      granularity: "day"
    }));
    expect(markup).toContain("当前区间暂无 Claude 场景数据");
    expect(markup).not.toContain("<svg");
  });

  it("keeps scene colors bound to the fixed scene order regardless of subset", () => {
    const markup = renderToStaticMarkup(createElement(AnalyticsSceneTrendChart, {
      buckets: [{
        key: "2026-08-07T00:00:00.000Z",
        label: "08/07 08时",
        total: 1,
        series: [{ scene: "thinking", requests: 1, error_requests: 0 }]
      }],
      granularity: "hour"
    }));
    expect(markup).toContain("scene-thinking");
    expect(markup).toContain("思考");
    expect(markup).not.toContain("scene-default");
  });
});
