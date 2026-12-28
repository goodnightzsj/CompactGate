import { Component, lazy, Suspense, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { StudioPage } from "../app-types.js";
import type { ClaudeScene, LogDrilldownFilter, LogSearchRecoveryFilter, RequestLogEntry, RouteKind, StreamOutcome } from "../../shared/types.js";
import type { LogSampleGroupTarget } from "../logs/LogSampleGroups.js";
import { DashboardPage } from "../dashboard/DashboardPage.js";
import type { ConfigDisplayScope } from "../config/ConfigPage.js";
import type { UsagePreferences } from "../analytics/UsageAnalyticsPage.js";
import type { AnalyticsPreferences } from "../analytics/AnalyticsDashboardPage.js";
import type { AnalyticsSnapshotCache } from "../analytics/analytics-data.js";
import type { AnalyticsProfileOption } from "../analytics/AnalyticsShared.js";
import {
  readAnalyticsPreferencesFromHash,
  readUsagePreferencesFromHash,
  useAnalyticsPreferencesUrl
} from "../analytics/analytics-url.js";

const AnalyticsDashboardPage = lazy(() => import("../analytics/AnalyticsDashboardPage.js").then((page) => ({ default: page.AnalyticsDashboardPage })));
const UsageAnalyticsPage = lazy(() => import("../analytics/UsageAnalyticsPage.js").then((page) => ({ default: page.UsageAnalyticsPage })));
const HealthPage = lazy(() => import("../health/HealthPage.js").then((page) => ({ default: page.HealthPage })));
const LogsPage = lazy(() => import("../logs/LogsPage.js").then((page) => ({ default: page.LogsPage })));
const LogSamplesPage = lazy(() => import("../logs/LogSamplesPage.js").then((page) => ({ default: page.LogSamplesPage })));
const RoutesPage = lazy(() => import("../routes/RoutesPage.js").then((page) => ({ default: page.RoutesPage })));
const ConfigPage = lazy(() => import("../config/ConfigPage.js").then((page) => ({ default: page.ConfigPage })));

/** Drilldown target shared by analytics clicks: a time range plus optional exact filters. */
type LogDrilldownTarget = LogDrilldownFilter & {
  host?: string;
  search?: string;
  keyName?: string | null;
  outcome?: StreamOutcome | null;
  endpoint?: string;
  statusCode?: number;
  errorSummary?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  minFirstTokenMs?: number;
  maxFirstTokenMs?: number;
  minPostFirstTokenMs?: number;
  maxPostFirstTokenMs?: number;
  minGenerationTps?: number;
  maxGenerationTps?: number;
  searchRecovery?: LogSearchRecoveryFilter;
  scene?: ClaudeScene;
  route?: RouteKind;
  profile_id?: string | null;
};

export type StudioPageOutletProps = {
  configPage: Omit<ComponentProps<typeof ConfigPage>, "displayScope" | "onDisplayScopeChange">;
  currentPage: StudioPage;
  historyPollingPaused: boolean;
  dashboardPage: Omit<ComponentProps<typeof DashboardPage>, "onNavigate">;
  healthMode: boolean;
  healthPage: Omit<ComponentProps<typeof HealthPage>, "onConfigure">;
  logsPage: Omit<ComponentProps<typeof LogsPage>, "onOpenSamples">;
  /** Configured Codex/Claude profiles shared by the analytics and usage filter bars. */
  profileOptions: readonly AnalyticsProfileOption[];
  pageError: string | null;
  /** True when the failed refresh left previously loaded data on screen. */
  hasStaleData: boolean;
  onRetry: () => void;
  onLogDrilldown: (filter: LogDrilldownTarget) => void;
  /** Clears log filters and selects the error status for the logs page. */
  onLogErrorFilter: () => void;
  /** Clears other log filters and applies a free-text search (command palette). */
  onLogSearch: (search: string) => void;
  /** Resets log filters and writes `open=<request_id>` for the logs page. */
  onLogOpen: (requestId: string) => void;
  /** Prefills the route test form with this request's method, path and body. */
  onLogPreview: (entry: RequestLogEntry) => void;
  /** Narrows the log filters to one sample group (host, route, model search). */
  onLogSampleFilter: (target: LogSampleGroupTarget) => void;
  /** Clears log filters and selects requests that used search fallback. */
  onSearchRecoveryLogs: () => void;
  routesPage: ComponentProps<typeof RoutesPage>;
};

export function StudioPageOutlet({
  configPage,
  currentPage,
  historyPollingPaused,
  dashboardPage,
  healthMode,
  healthPage,
  logsPage,
  profileOptions,
  pageError,
  hasStaleData,
  onRetry,
  onNavigate,
  onLogDrilldown,
  onLogErrorFilter,
  onLogOpen,
  onLogPreview,
  onLogSampleFilter,
  onSearchRecoveryLogs,
  routesPage
}: StudioPageOutletProps & { onNavigate: (page: StudioPage) => void }) {
  // Keep preferences and one successful snapshot per analytics page outside the keyed boundary, without
  // retaining hidden pages or their polling effects.
  const [configScope, setConfigScope] = useState<ConfigDisplayScope>("codex");
  const [usagePreferences, setUsagePreferences] = useState<UsagePreferences | null>(() =>
    typeof window === "undefined" ? null : readUsagePreferencesFromHash(window.location.hash)
  );
  const [analyticsPreferences, setAnalyticsPreferences] = useState<AnalyticsPreferences | null>(() =>
    typeof window === "undefined" ? null : readAnalyticsPreferencesFromHash(window.location.hash)
  );
  useAnalyticsPreferencesUrl(currentPage, analyticsPreferences, usagePreferences);
  const analyticsSnapshot = useRef<AnalyticsSnapshotCache | null>(null);
  const usageSnapshot = useRef<AnalyticsSnapshotCache<"usage"> | null>(null);
  const openLogs = (filter: LogDrilldownTarget) => {
    onLogDrilldown(filter);
    onNavigate("logs");
  };
  // Push `#logs` first so the open id lands on the logs hash, not the old page.
  const openLogRequest = (requestId: string) => {
    onNavigate("logs");
    onLogOpen(requestId);
  };
  const openErrorLogs = () => {
    onLogErrorFilter();
    onNavigate("logs");
  };
  const previewLogRequest = (entry: RequestLogEntry) => {
    onLogPreview(entry);
    onNavigate("routes");
  };
  const content = healthMode ? <HealthPage {...healthPage} onConfigure={(scope) => {
    setConfigScope(scope);
    configPage.onConfigTabChange("routes");
  }} onConfigureSearchFallback={() => configPage.onConfigTabChange("search")} /> : (
    <div className={`page-appear page-appear-${currentPage}`}>
      {pageError && (
        <div className="error-banner page-error-banner" role="alert">
          <span>
            {pageError}
            {hasStaleData && " 下面显示的是上次成功加载的数据。"}
          </span>
          <button type="button" className="btn btn-sm" onClick={onRetry}>
            重试
          </button>
        </div>
      )}

      {currentPage === "dashboard" && <DashboardPage {...dashboardPage} onNavigate={onNavigate} onOpenLog={openLogRequest} onOpenErrorLogs={openErrorLogs} />}

      {currentPage === "analytics" && <AnalyticsDashboardPage preferences={analyticsPreferences} onPreferencesChange={setAnalyticsPreferences} onNavigate={onNavigate} onOpenLogs={openLogs} onOpenLog={openLogRequest} snapshot={analyticsSnapshot} profileOptions={profileOptions} />}

      {currentPage === "usage" && <UsageAnalyticsPage preferences={usagePreferences} onPreferencesChange={setUsagePreferences} onNavigate={onNavigate} onOpenLogs={openLogs} snapshot={usageSnapshot} profileOptions={profileOptions} />}

      {currentPage === "routes" && <RoutesPage {...routesPage} />}

      {currentPage === "config" && <ConfigPage {...configPage} displayScope={configScope} onDisplayScopeChange={setConfigScope} onOpenSearchRecoveryLogs={() => {
        onSearchRecoveryLogs();
        onNavigate("logs");
      }} />}

      {(currentPage === "logs" || currentPage === "samples") && historyPollingPaused && (
        <div className="panel" role="status">
          浏览较早日志时已暂停轮询。
          <button type="button" className="btn btn-sm" disabled={logsPage.isLoadingLogs} onClick={logsPage.onRetryLogs}>
            返回最新日志
          </button>
        </div>
      )}

      {currentPage === "logs" && <LogsPage {...logsPage} onOpenSamples={() => onNavigate("samples")} onPreviewRoute={previewLogRequest} />}

      {currentPage === "samples" && <LogSamplesPage {...logsPage} onBack={() => onNavigate("logs")} onOpenGroupInLogs={(target) => {
        onLogSampleFilter(target);
        onNavigate("logs");
      }} />}
    </div>
  );

  return <PageLoadBoundary key={healthMode ? "health" : currentPage}>{content}</PageLoadBoundary>;
}

// Keep the navigation and draft-owning hooks mounted when a page chunk fails.
class PageLoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error("Studio page failed to load or render", error);
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="error-banner page-error-banner" role="alert">
          <span>页面加载失败。可以切换到其他页面，或刷新后重试；刷新会丢失未保存的修改。</span>
          <button type="button" className="btn btn-sm" onClick={() => window.location.reload()}>
            刷新页面
          </button>
        </div>
      );
    }

    return <Suspense fallback={<div className="panel" role="status">正在加载页面…</div>}>{this.props.children}</Suspense>;
  }
}
