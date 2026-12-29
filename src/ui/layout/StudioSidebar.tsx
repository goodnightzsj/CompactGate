import { Fragment, useEffect, useRef, type ReactNode } from "react";
import type { HealthResponse } from "../../shared/types.js";
import type { StudioPage, ThemeMode } from "../app-types.js";
import { upstreamHealthBadge } from "../health/health-status.js";
import { StudioSidebarFooter } from "./StudioSidebarFooter.js";
import { commandPaletteShortcutLabel } from "../shared/studio-commands.js";
import { preloadStudioPage } from "../app/studio-page-chunks.js";

const ICON_PROPS = {
  width: 16,
  height: 16,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true
};

function IconDashboard() {
  return (
    <svg {...ICON_PROPS}>
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="9" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
    </svg>
  );
}

function IconAnalytics() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M2.5 13.5h11" />
      <path d="M3.5 11V8.5M7 11V4.5M10.5 11V6.5M14 11V2.5" />
    </svg>
  );
}

function IconUsage() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M2.5 12.5 5.8 9l2.5 1.8 5.2-6.3" />
      <circle cx="5.8" cy="9" r="0.8" />
      <circle cx="8.3" cy="10.8" r="0.8" />
      <circle cx="13.5" cy="4.5" r="0.8" />
    </svg>
  );
}

function IconRoutes() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M2.5 4.5h7a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h0" />
      <path d="M2.5 4.5h-1" />
      <circle cx="2.5" cy="4.5" r="1" />
      <path d="M13.5 4.5h-1" />
      <path d="M2.5 11.5h7a2 2 0 0 0 2-2v-3a2 2 0 0 1 2-2h0" />
      <circle cx="13.5" cy="4.5" r="1" />
      <path d="M13.5 11.5h-1" />
      <circle cx="13.5" cy="11.5" r="1" />
      <circle cx="2.5" cy="11.5" r="1" />
    </svg>
  );
}

function IconConfig() {
  return (
    <svg {...ICON_PROPS}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.8 3.8l1.4 1.4M10.8 10.8l1.4 1.4M12.2 3.8l-1.4 1.4M5.2 10.8l-1.4 1.4" />
    </svg>
  );
}

function IconLogs() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M4 2.5h8a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5Z" />
      <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" />
    </svg>
  );
}

function IconHealth() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M8 2.8 9.4 4.2M9.4 4.2l1.4-1.4M9.4 4.2v0" />
      <path d="M8 13.5a5 5 0 0 0 5-5H3a5 5 0 0 0 5 5Z" />
      <path d="M8 3a4 4 0 0 1 4 4H4a4 4 0 0 1 4-4Z" />
      <path d="M3 8.5h10" />
    </svg>
  );
}

export function StudioSidebar({
  currentPage,
  onNavigate,
  onOpenCommandPalette,
  health,
  themeMode,
  onThemeModeChange
}: {
  currentPage: StudioPage;
  onNavigate: (page: StudioPage) => void;
  onOpenCommandPalette?: () => void;
  health: HealthResponse | null;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
}) {
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const revealCurrentPage = () => {
      const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (!active || nav.scrollWidth <= nav.clientWidth) return;
      const bounds = nav.getBoundingClientRect();
      const item = active.getBoundingClientRect();
      nav.scrollLeft += item.left - bounds.left - (nav.clientWidth - item.width) / 2;
    };
    revealCurrentPage();
    const observer = new ResizeObserver(revealCurrentPage);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [currentPage]);

  const primaryStatus = upstreamHealthBadge(health?.primary);
  const compactStatus = upstreamHealthBadge(health?.compact);
  const claudePrimaryStatus = upstreamHealthBadge(health?.claude?.primary);

  const navItems: Array<{ page: StudioPage; label: string; icon: ReactNode; group?: string }> = [
    { page: "dashboard", label: "总览", icon: <IconDashboard />, group: "概况" },
    { page: "analytics", label: "仪表盘", icon: <IconAnalytics />, group: "观测" },
    { page: "usage", label: "用量", icon: <IconUsage /> },
    { page: "logs", label: "日志", icon: <IconLogs /> },
    { page: "samples", label: "样本概览", icon: <IconAnalytics /> },
    { page: "routes", label: "路由", icon: <IconRoutes />, group: "管理" },
    { page: "config", label: "配置", icon: <IconConfig /> },
    { page: "health", label: "健康", icon: <IconHealth /> }
  ];

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <div className="sidebar-mark" aria-hidden="true">CG</div>
        <div className="sidebar-brand-text">
          <h1>CompactGate</h1>
          <span>Operator Console</span>
        </div>
      </div>

      {onOpenCommandPalette && (
        <button type="button" className="sidebar-command-trigger" onClick={onOpenCommandPalette} aria-label="打开命令面板">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="m10.5 10.5 3 3" strokeLinecap="round" />
          </svg>
          <span>搜索或跳转</span>
          <kbd className="command-kbd">{commandPaletteShortcutLabel()}</kbd>
        </button>
      )}

      <nav className="sidebar-nav" aria-label="主导航" ref={navRef}>
        {navItems.map((item) => (
          <Fragment key={item.page}>
            {item.group && <span className="sidebar-group-label">{item.group}</span>}
            <button
              className={`sidebar-nav-item ${currentPage === item.page ? "is-active" : ""}`}
              aria-current={currentPage === item.page ? "page" : undefined}
              onMouseEnter={() => preloadStudioPage(item.page)}
              onFocus={() => preloadStudioPage(item.page)}
              onClick={() => onNavigate(item.page)}
            >
              <span className="sidebar-nav-icon">{item.icon}</span>
              {item.label}
            </button>
          </Fragment>
        ))}
      </nav>

      <StudioSidebarFooter
        primaryStatus={primaryStatus}
        compactStatus={compactStatus}
        claudePrimaryStatus={claudePrimaryStatus}
        themeMode={themeMode}
        onThemeModeChange={onThemeModeChange}
      />
    </aside>
  );
}
