import { useState } from "react";
import type {
  HealthResponse,
  RouteKind
} from "../../shared/types.js";
import { upstreamHealthBadge } from "../health/health-status.js";
import { pagePathForStudioPage } from "../routing.js";
import { errorSummary } from "../shared/api.js";
import type { StudioPage } from "../app-types.js";

const ROUTE_COUNT_CARDS: ReadonlyArray<{ route: RouteKind; label: string }> = [
  { route: "primary", label: "Codex 主路由" },
  { route: "compact", label: "Compact 压缩" },
  { route: "claude", label: "Claude 路由" }
];

export function DashboardStatsGrid({
  health,
  listen,
  logCounts,
  onNavigate,
  onOpenRouteLogs
}: {
  health: HealthResponse | null;
  listen: string | null;
  logCounts: Record<"all" | RouteKind, number> | null;
  onNavigate: (page: StudioPage) => void;
  /** Clears log filters and opens the logs page filtered to one route. */
  onOpenRouteLogs?: (route: RouteKind) => void;
}) {
  const codexPrimaryOk = upstreamHealthBadge(health?.primary).tone === "good";
  const codexCompactOk = upstreamHealthBadge(health?.compact).tone === "good";
  const claudeOk = upstreamHealthBadge(health?.claude?.primary).tone === "good";
  const totalRoutes = 3;
  const readyRoutes = [codexPrimaryOk, codexCompactOk, claudeOk].filter(Boolean).length;
  const allReady = readyRoutes === totalRoutes;

  return (
    <div className="dashboard-grid">
      <div className="stat-card">
        <div className="stat-card-label">服务端点</div>
        {listen ? <>
          <EndpointDisplay key={`openai-${listen}`} label="OpenAI" tone="codex" endpoint={`http://${listen}/v1`} />
          <EndpointDisplay key={`claude-${listen}`} label="Claude" tone="claude" endpoint={`http://${listen}/anthropic`} />
        </> : <p role="status">等待监听地址</p>}
      </div>

      <div className="stat-card">
        <div className="stat-card-label">保留日志累计</div>
        <div className="dashboard-stat-count-grid">
          {ROUTE_COUNT_CARDS.map(({ route, label }) => {
            const value = logCounts?.[route];
            if (!onOpenRouteLogs) {
              return <div key={route}>
                <div className="stat-card-value">{value ?? "—"}</div>
                <div className="stat-card-meta">{label}</div>
              </div>;
            }
            return <button
              key={route}
              type="button"
              className="dashboard-stat-count-button"
              disabled={!logCounts}
              title={`查看 ${label} 日志`}
              aria-label={value === undefined ? `查看 ${label} 日志` : `查看 ${label} 日志（保留 ${value} 条）`}
              onClick={() => onOpenRouteLogs(route)}
            >
              <span className="stat-card-value">{value ?? "—"}</span>
              <span className="stat-card-meta">{label} <span aria-hidden="true">↗</span></span>
            </button>;
          })}
        </div>
      </div>

      <div className="stat-card">
        <div className="stat-card-label">上游配置</div>
        <div className={`dashboard-health-summary ${allReady ? "is-good" : "is-warn"}`}>
          <div className="dashboard-health-summary-value">{health ? `${readyRoutes}/${totalRoutes}` : "—"}</div>
          <div className="dashboard-health-summary-meta">
            {!health ? "等待健康数据" : allReady ? "全部配置就绪" : `${totalRoutes - readyRoutes} 条路由需要关注`}
          </div>
          <a className="dashboard-health-summary-link" href={pagePathForStudioPage("health")} onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onNavigate("health");
          }}>查看详情 →</a>
        </div>
      </div>
    </div>
  );
}

function EndpointDisplay({ label, tone, endpoint }: { label: string; tone: string; endpoint: string }) {
  const [copyResult, setCopyResult] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopyResult("已复制");
    } catch (cause) {
      setCopyResult(`复制失败：${errorSummary(cause)}`);
    }
  }
  return (
    <div className="endpoint-display">
      <span className={`route-chip ${tone}`}>{label}</span>
      <code>{endpoint}</code>
      <button className="btn btn-sm" type="button" aria-label={`复制 ${label} 端点`} onClick={() => void copy()}>{copyResult === "已复制" ? "已复制" : "复制"}</button>
      <span className={copyResult.startsWith("复制失败") ? "endpoint-copy-status" : "visually-hidden"} role="status">{copyResult}</span>
    </div>
  );
}
