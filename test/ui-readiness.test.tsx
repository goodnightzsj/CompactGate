import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DashboardStatsGrid } from "../src/ui/dashboard/DashboardStatsGrid.js";
import { DashboardPage } from "../src/ui/dashboard/DashboardPage.js";
import { HealthPage } from "../src/ui/health/HealthPage.js";
import { startApp } from "./helpers/server-test-utils.js";
import type { HealthResponse } from "../src/shared/types.js";

describe("unavailable studio snapshots", () => {
  it("only advertises dashboard endpoints from health, never from the next startup configuration", async () => {
    const app = await startApp();
    const config = app.config.toPublicConfig();
    const health = await (await fetch(`${app.url}/api/health`)).json() as HealthResponse;
    const listen = new URL(app.url).host;
    for (const live of [{ ...health, listen }, null]) {
      const markup = renderToStaticMarkup(<DashboardPage config={config} health={live} logs={[]} logCounts={null}
        logError={null} saveState="idle" hasPendingChanges={false} onRetryLogs={() => undefined}
        onExport={() => undefined} onNavigate={() => undefined} />);
      expect(markup).not.toContain(`http://${config.listen}/`);
      if (live) {
        expect(markup).toContain(`http://${listen}/v1`);
        expect(markup).toContain(`http://${listen}/anthropic`);
      } else {
        expect(markup).not.toContain("复制 OpenAI 端点");
      }
    }
  });
  it("does not claim a default configuration or offer export before config loads", () => {
    const markup = renderToStaticMarkup(<DashboardPage config={null} health={null} logs={[]} logCounts={null}
      logError={null} saveState="idle" hasPendingChanges={false} onRetryLogs={() => undefined}
      onExport={() => undefined} onNavigate={() => undefined} />);
    expect(markup).not.toContain("使用默认配置");
    expect(markup).not.toContain("http://127.0.0.1:7865");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>导出配置/);
  });
  it("does not count unknown routes as unhealthy on the dashboard", () => {
    const markup = renderToStaticMarkup(<DashboardStatsGrid health={null} listen="127.0.0.1:7865" logCounts={null} onNavigate={() => undefined} />);
    expect(markup).not.toContain("3 条路由需要关注");
    expect(markup).not.toContain("0/3");
    expect(markup).toContain("等待健康数据");
  });

  it("renders retained route counts as log drilldown buttons only when a handler is provided", () => {
    const counts = { all: 12, primary: 7, compact: 3, claude: 2 };
    const plain = renderToStaticMarkup(<DashboardStatsGrid health={null} listen="127.0.0.1:7865" logCounts={counts} onNavigate={() => undefined} />);
    expect(plain).not.toContain("dashboard-stat-count-button");
    expect(plain).toContain("Codex 主路由");
    const linked = renderToStaticMarkup(<DashboardStatsGrid health={null} listen="127.0.0.1:7865" logCounts={counts} onNavigate={() => undefined} onOpenRouteLogs={() => undefined} />);
    expect(linked).toContain('class="dashboard-stat-count-button"');
    expect(linked).toContain('aria-label="查看 Codex 主路由 日志（保留 7 条）"');
    expect(linked).toContain('aria-label="查看 Compact 压缩 日志（保留 3 条）"');
    expect(linked).toContain('aria-label="查看 Claude 路由 日志（保留 2 条）"');
    const loading = renderToStaticMarkup(<DashboardStatsGrid health={null} listen="127.0.0.1:7865" logCounts={null} onNavigate={() => undefined} onOpenRouteLogs={() => undefined} />);
    expect(loading).toContain('aria-label="查看 Codex 主路由 日志"');
    expect(loading).toContain('class="dashboard-stat-count-button" disabled=""');
  });

  it("does not claim missing credentials or zero readiness before a health snapshot", () => {
    const markup = renderToStaticMarkup(<HealthPage health={null} error={null} isRefreshing={false}
      onRefresh={() => undefined} onConfigure={() => undefined} />);
    expect(markup).not.toContain("当前没有可用密钥");
    expect(markup).not.toContain("未保存");
    expect(markup).not.toContain("0/3");
    expect(markup).not.toContain("3 条需要补全");
    expect(markup).toContain("等待首次健康采样");
  });
});
