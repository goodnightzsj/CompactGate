import { useEffect, useState } from "react";
import type { ConfigProfileScope, HealthResponse } from "../../shared/types.js";
import { HealthClaudeSchedulingSection } from "./HealthClaudeSchedulingSection.js";
import { HealthDetailGrid } from "./HealthDetailGrid.js";
import { HealthEndpointCard } from "./HealthEndpointCard.js";
import { HealthHeroSection } from "./HealthHeroSection.js";
import { HealthPrimaryFailoverSection } from "./HealthPrimaryFailoverSection.js";
import { HealthRuntimeSection } from "./HealthRuntimeSection.js";
import { HealthSchedulingEventsSection } from "./HealthSchedulingEventsSection.js";
import { HealthSearchFallbackSection } from "./HealthSearchFallbackSection.js";
import {
  overallHealthBadge,
  upstreamHealthBadge
} from "./health-status.js";

const HEALTH_SECTIONS = [
  { id: "health-title", label: "概览" },
  { id: "health-runtime-title", label: "存储与客户端" },
  { id: "health-primary-failover-title", label: "Primary 调度" },
  { id: "health-claude-scheduling-title", label: "Claude 调度" },
  { id: "health-scheduling-events-title", label: "最近调度事件" },
  { id: "health-search-fallback-title", label: "搜索回退" },
  { id: "health-detail", label: "详情" }
] as const;

export function HealthPage({
  health,
  error,
  isRefreshing,
  autoRefreshPaused = false,
  onToggleAutoRefresh,
  onRefresh,
  onConfigure,
  onConfigureSearchFallback
}: {
  health: HealthResponse | null;
  error: string | null;
  isRefreshing: boolean;
  autoRefreshPaused?: boolean;
  onToggleAutoRefresh?: () => void;
  onRefresh: () => void;
  onConfigure: (scope: ConfigProfileScope) => void;
  onConfigureSearchFallback?: () => void;
}) {
  const primaryStatus = upstreamHealthBadge(health?.primary);
  const compactStatus = upstreamHealthBadge(health?.compact);
  const claudePrimaryStatus = upstreamHealthBadge(health?.claude.primary);
  const overallStatus = overallHealthBadge(health);
  const routeStatuses = [
    { label: "Codex 主路由", status: primaryStatus },
    { label: "Codex 压缩", status: compactStatus },
    { label: "Claude 主路由", status: claudePrimaryStatus }
  ];
  const readyRoutes = routeStatuses.filter((item) => item.status.tone === "good").length;
  const attentionRoutes = health ? routeStatuses.filter((item) => item.status.tone === "warn").length : 0;
  const failedRoutes = routeStatuses.filter((item) => item.status.tone === "bad").length;
  const totalRoutes = routeStatuses.length;
  const listenUrl = health?.listen ? `http://${health.listen}` : "等待监听地址";
  const openAiEndpoint = health?.listen ? `http://${health.listen}/v1` : "等待监听地址";
  const claudeEndpoint = health?.listen ? `http://${health.listen}/anthropic` : "等待监听地址";
  const [activeSection, setActiveSection] = useState<string>(HEALTH_SECTIONS[0].id);

  useEffect(() => {
    const updateActive = () => {
      const workspace = document.querySelector<HTMLElement>(".health-workspace");
      const threshold = Math.max(workspace?.getBoundingClientRect().top ?? 0, 0) + 28;
      let active: string = HEALTH_SECTIONS[0].id;
      for (const section of HEALTH_SECTIONS) {
        const element = document.getElementById(section.id);
        if (element && element.getBoundingClientRect().top <= threshold) active = section.id;
      }
      setActiveSection(active);
    };
    updateActive();
    // Capture catches scrolling from the workspace and the mobile main-content.
    window.addEventListener("scroll", updateActive, true);
    window.addEventListener("resize", updateActive);
    return () => {
      window.removeEventListener("scroll", updateActive, true);
      window.removeEventListener("resize", updateActive);
    };
  }, []);

  return (
    <div className="health-page page-appear">
      <div className="page-header health-page-header">
        <div>
          <p className="eyebrow">健康检查</p>
          <h2>上游装配状态</h2>
          <p className="page-description">检查地址与凭据装配。实际请求是否成功，请结合请求日志判断。</p>
        </div>

        <div className="health-page-actions">
          {onToggleAutoRefresh && (
            <button
              type="button"
              className={`btn health-auto-refresh${autoRefreshPaused ? " is-paused" : ""}`}
              aria-pressed={autoRefreshPaused}
              title={autoRefreshPaused ? "恢复每 4 秒自动刷新健康状态" : "暂停每 4 秒自动刷新；手动刷新仍可使用"}
              onClick={onToggleAutoRefresh}
            >
              {autoRefreshPaused ? "恢复自动刷新" : "暂停自动刷新"}
            </button>
          )}
          <button className="btn btn-primary" type="button" onClick={onRefresh} disabled={isRefreshing}>
            {isRefreshing ? "刷新中..." : "刷新状态"}
          </button>
        </div>
      </div>

      {error && <p className="error-banner" role="alert">{error} {health ? "以下为上次成功采样，当前状态尚未确认。" : "尚未取得健康数据。"}</p>}

      <nav className="health-section-nav" aria-label="健康页区块导航">
        {HEALTH_SECTIONS.map((item) => {
          const active = activeSection === item.id;
          return <button
            key={item.id}
            type="button"
            className={`health-section-nav-item ${active ? "is-active" : ""}`}
            aria-current={active ? "location" : undefined}
            onClick={() => {
              setActiveSection(item.id);
              document.getElementById(item.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          >
            {item.label}
          </button>;
        })}
      </nav>

      <div className="health-workspace" role="region" aria-label="健康检查详情" tabIndex={0}>
      <HealthHeroSection
        overallStatus={overallStatus}
        readyRoutes={readyRoutes}
        attentionRoutes={attentionRoutes}
        failedRoutes={failedRoutes}
        totalRoutes={totalRoutes}
        listenUrl={listenUrl}
        refreshedAt={health?.time ?? null}
        isRefreshing={isRefreshing}
        autoRefreshPaused={autoRefreshPaused}
      />

      <section className="health-grid">
        <HealthEndpointCard
          title="Codex 主路由"
          route="primary"
          credentialScope="primary"
          badgeLabel="Codex 主"
          summary="处理普通 OpenAI 兼容 /v1 请求"
          upstream={health?.primary}
          onConfigure={() => onConfigure("codex")}
        />
        <HealthEndpointCard
          title="Codex 压缩路由"
          route="compact"
          credentialScope="compact"
          badgeLabel="Codex 压缩"
            summary="处理 local/Remote V1；Remote V2 复用主路由"
          upstream={health?.compact}
          onConfigure={() => onConfigure("codex")}
        />
        <HealthEndpointCard
          title="Claude 主路由"
          route="claude"
          credentialScope="claude_primary"
          badgeLabel="Claude 主"
          summary="处理所有 Anthropic Messages 请求"
          upstream={health?.claude.primary}
          onConfigure={() => onConfigure("claude")}
        />
      </section>

      <section className="health-entry-grid" aria-label="代理入口">
        <div className="health-entry-card">
          <span>OpenAI 兼容入口</span>
          <code>{openAiEndpoint}</code>
          <small>Codex 普通请求和 compact 请求都从这里进入。</small>
        </div>
        <div className="health-entry-card is-claude">
          <span>Anthropic 兼容入口</span>
          <code>{claudeEndpoint}</code>
          <small>所有 Claude Messages 请求使用这个入口。</small>
        </div>
      </section>

      <HealthRuntimeSection health={health} />

      <HealthPrimaryFailoverSection health={health} onRefresh={onRefresh} onConfigure={() => onConfigure("codex")} />

      <HealthClaudeSchedulingSection health={health} onRefresh={onRefresh} onConfigure={() => onConfigure("claude")} />

      <HealthSchedulingEventsSection health={health} />

      <HealthSearchFallbackSection health={health} onRefresh={onRefresh} onConfigure={onConfigureSearchFallback} />

      <HealthDetailGrid
        health={health}
        failedRoutes={failedRoutes}
        attentionRoutes={attentionRoutes}
      />
      </div>
    </div>
  );
}
