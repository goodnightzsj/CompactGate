import type { ComponentProps } from "react";
import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { routeLabel } from "../../shared/route-meta.js";
import { streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { logSearchRecoveryFilterLabel } from "../../shared/web-search-recovery.js";
import { formatDurationMs } from "../shared/format.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import type { LogsPage } from "./LogsPage.js";
import { LogLivePauseButton, LogLivePausedNotice, useLogLivePauseShortcut } from "./LogLivePauseButton.js";
import { LogSampleGroups, type LogSampleGroupTarget } from "./LogSampleGroups.js";
import { logDrilldownRange } from "./log-time-presets.js";
import { ALL_HOSTS_FILTER } from "./log-utils.js";

type LogSamplesPageProps = Pick<ComponentProps<typeof LogsPage>,
  "logs" | "totalLogCount" | "hasMoreLogs" | "isLoadingLogs" | "isLoadingMoreLogs" |
  "hasStaleLogs" | "error" | "onRetryLogs" | "onLoadMore" | "drilldown" |
  "livePaused" | "pausedLiveCount" | "onToggleLivePaused" |
  "routeFilter" | "statusFilter" | "hostFilter" | "searchFilter" | "responseModelFilter" | "keyNameFilter" | "outcomeFilter" | "endpointFilter" | "statusCodeFilter" | "errorSummaryFilter" | "minDurationMs" | "maxDurationMs" | "minFirstTokenMs" | "maxFirstTokenMs" | "minPostFirstTokenMs" | "maxPostFirstTokenMs" | "minGenerationTps" | "maxGenerationTps" | "searchRecoveryFilter" | "sceneFilter" | "profileIdFilter" | "profileOptions"
> & { onBack: () => void; onOpenGroupInLogs?: (target: LogSampleGroupTarget) => void; onOpenRequestInLogs?: (requestId: string) => void };

export function LogSamplesPage({
  logs, totalLogCount, hasMoreLogs, isLoadingLogs, isLoadingMoreLogs, hasStaleLogs,
  livePaused = false, pausedLiveCount = 0, onToggleLivePaused,
  error, onRetryLogs, onLoadMore, drilldown, routeFilter, statusFilter, hostFilter, searchFilter, responseModelFilter, keyNameFilter, outcomeFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, profileOptions, onBack,
  onOpenGroupInLogs, onOpenRequestInLogs
}: LogSamplesPageProps) {
  useLogLivePauseShortcut(onToggleLivePaused);
  const drilldownRange = drilldown ? logDrilldownRange(drilldown) : null;
  const profileLabel = profileIdFilter === undefined ? null
    : !profileIdFilter ? "未记录档案"
      : profileOptions?.find((option) => option.value === profileIdFilter)?.label ?? profileIdFilter;
  const scope = [
    drilldown?.model !== undefined ? `响应模型：${drilldown.model ?? "未识别模型"}（精确）` : null,
    drilldownRange ? `开始时间：${drilldownRange.label}（${drilldownRange.meta}）` : null,
    routeFilter !== "all" ? routeLabel(routeFilter) : null,
    statusFilter !== "all" ? (statusFilter === "error" ? "错误" : "正常") : null,
    hostFilter !== ALL_HOSTS_FILTER ? `上游：${hostFilter}` : null,
    responseModelFilter !== undefined ? `响应模型：${responseModelFilter ?? "未识别模型"}` : null,
    keyNameFilter !== undefined ? `凭据：${keyNameFilter ?? "未标注凭据"}` : null,
    profileLabel !== null ? `档案：${profileLabel}` : null,
    outcomeFilter !== undefined ? `结果：${streamOutcomeLabel(outcomeFilter)}` : null,
    endpointFilter !== undefined ? `端点：${endpointFilter}` : null,
    statusCodeFilter !== undefined ? `状态码：${statusCodeFilter}` : null,
    errorSummaryFilter !== undefined ? `错误：${errorSummaryFilter}` : null,
    minDurationMs !== undefined ? `耗时 ≥ ${formatDurationMs(minDurationMs)}` : null,
    maxDurationMs !== undefined ? `耗时 < ${formatDurationMs(maxDurationMs)}` : null,
    minFirstTokenMs !== undefined ? `首响应 ≥ ${formatDurationMs(minFirstTokenMs)}` : null,
    maxFirstTokenMs !== undefined ? `首响应 < ${formatDurationMs(maxFirstTokenMs)}` : null,
    minPostFirstTokenMs !== undefined ? `首响应后耗时 ≥ ${formatDurationMs(minPostFirstTokenMs)}` : null,
    maxPostFirstTokenMs !== undefined ? `首响应后耗时 < ${formatDurationMs(maxPostFirstTokenMs)}` : null,
    minGenerationTps !== undefined ? `生成速度 ≥ ${minGenerationTps} tok/s` : null,
    maxGenerationTps !== undefined ? `生成速度 < ${maxGenerationTps} tok/s` : null,
    searchRecoveryFilter !== undefined ? `搜索回退：${logSearchRecoveryFilterLabel(searchRecoveryFilter)}` : null,
    sceneFilter !== undefined ? `Claude 场景：${CLAUDE_SCENE_LABELS[sceneFilter]}` : null,
    searchFilter ? `搜索：${searchFilter}` : null
  ].filter(Boolean).join(" · ");

  function filterLink(): string {
    const { origin, pathname, search, hash } = window.location;
    return hash.startsWith("#samples") ? window.location.href : `${origin}${pathname}${search}#samples`;
  }

  return <>
    <div className="page-header">
      <div>
        <p className="eyebrow">流量日志</p>
        <h2>样本概览</h2>
      </div>
      <div className="logs-page-actions">
        {onToggleLivePaused && (
          <LogLivePauseButton
            livePaused={livePaused}
            pausedLiveCount={pausedLiveCount}
            onToggle={onToggleLivePaused}
          />
        )}
        <CopyActionButton
          className="log-samples-copy-filter-link"
          ariaLabel="复制当前筛选链接"
          idleText="复制筛选链接"
          copiedText="已复制"
          copiedStatus="已复制筛选链接"
          getText={filterLink}
        />
        <button type="button" className="btn btn-sm" onClick={onBack}>返回请求日志</button>
      </div>
    </div>
    {onToggleLivePaused && (
      <LogLivePausedNotice
        livePaused={livePaused}
        pausedLiveCount={pausedLiveCount}
        onToggle={onToggleLivePaused}
      />
    )}
    <p className="log-sample-scope">{scope || "未限定筛选条件"}。与请求日志共用筛选，可返回调整。</p>

    {error && <div className="error-banner page-error-banner" role="alert">
      <span>{error}{hasStaleLogs && " 当前结果尚未更新，下面保留上次成功加载的结果。"}</span>
      <button type="button" className="btn btn-sm" disabled={isLoadingLogs} onClick={onRetryLogs}>
        {isLoadingLogs ? "重试中..." : "重试日志"}
      </button>
    </div>}

    {logs.length > 0 ? <LogSampleGroups logs={logs} stale={hasStaleLogs || isLoadingLogs} onOpenInLogs={onOpenGroupInLogs} onOpenRequest={onOpenRequestInLogs} profileOptions={profileOptions} /> : (
      <div className="empty-state" role="status">
        <strong>{isLoadingLogs ? "正在加载样本..." : error ? "尚无可显示的样本" : "暂无请求样本"}</strong>
        {!isLoadingLogs && <span>{error ? "可重试加载，已选筛选条件会保留。" : "当前范围内没有已加载记录，可返回请求日志调整筛选。"}</span>}
      </div>
    )}

    {hasMoreLogs && <div className="log-load-more">
      <button type="button" className="btn" onClick={onLoadMore} disabled={hasStaleLogs || isLoadingLogs || isLoadingMoreLogs}>
        {isLoadingMoreLogs ? "加载中..." : `加载更早日志 (${logs.length}/${totalLogCount})`}
      </button>
    </div>}
  </>;
}
