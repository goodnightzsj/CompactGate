import { useMemo, type ComponentProps } from "react";
import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { routeLabel } from "../../shared/route-meta.js";
import { streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { requestResultCategoryLabel } from "../../shared/result-category.js";
import type { LogStatusKind, RouteKind } from "../../shared/types.js";
import { logSearchRecoveryFilterLabel } from "../../shared/web-search-recovery.js";
import { formatDurationMs } from "../shared/format.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import { CustomSelect } from "../shared/CustomSelect.js";
import { DateRangePicker } from "../analytics/DateRangePicker.js";
import { modelFilterSelectOptions } from "../shared/model-filter-options.js";
import type { LogsPage } from "./LogsPage.js";
import { LogLivePauseButton, LogLivePausedNotice, useLogLivePauseShortcut } from "./LogLivePauseButton.js";
import { LogSampleGroups, type LogSampleGroupTarget } from "./LogSampleGroups.js";
import {
  activeLogTimePreset,
  applyLogDateRange,
  applyLogTimePreset,
  LOG_TIME_PRESETS,
  logDrilldownDateInputs,
  logDrilldownRange
} from "./log-time-presets.js";
import { ALL_HOSTS_FILTER, logRouteFilterOptions, logStatusFilterOptions } from "./log-utils.js";

type LogsPageProps = ComponentProps<typeof LogsPage>;

type LogSamplesPageProps = Pick<LogsPageProps,
  "logs" | "totalLogCount" | "hasMoreLogs" | "isLoadingLogs" | "isLoadingMoreLogs" |
  "hasStaleLogs" | "error" | "onRetryLogs" | "onLoadMore" | "drilldown" |
  "livePaused" | "pausedLiveCount" | "onToggleLivePaused" |
  "routeFilter" | "statusFilter" | "hostFilter" | "searchFilter" | "responseModelFilter" | "keyNameFilter" | "outcomeFilter" | "resultCategoryFilter" | "endpointFilter" | "statusCodeFilter" | "errorSummaryFilter" | "minDurationMs" | "maxDurationMs" | "minFirstTokenMs" | "maxFirstTokenMs" | "minPostFirstTokenMs" | "maxPostFirstTokenMs" | "minGenerationTps" | "maxGenerationTps" | "searchRecoveryFilter" | "sceneFilter" | "profileIdFilter" | "profileOptions"
> & {
  onBack: () => void;
  onOpenGroupInLogs?: (target: LogSampleGroupTarget) => void;
  onOpenRequestInLogs?: (requestId: string) => void;
  /** Quick filters mirror the logs toolbar; older harnesses omit them and render no bar. */
  logCounts?: LogsPageProps["logCounts"];
  statusCounts?: LogsPageProps["statusCounts"];
  modelCounts?: LogsPageProps["modelCounts"];
  onRouteFilterChange?: LogsPageProps["onRouteFilterChange"];
  onStatusFilterChange?: LogsPageProps["onStatusFilterChange"];
  onSearchFilterChange?: LogsPageProps["onSearchFilterChange"];
  onResponseModelFilterChange?: LogsPageProps["onResponseModelFilterChange"];
  onDrilldownChange?: LogsPageProps["onDrilldownChange"];
};

const EMPTY_ROUTE_COUNTS = { all: 0, primary: 0, compact: 0, claude: 0 };
const EMPTY_STATUS_COUNTS = { all: 0, normal: 0, error: 0 };

export function LogSamplesPage({
  logs, totalLogCount, hasMoreLogs, isLoadingLogs, isLoadingMoreLogs, hasStaleLogs,
  livePaused = false, pausedLiveCount = 0, onToggleLivePaused,
  error, onRetryLogs, onLoadMore, drilldown, routeFilter, statusFilter, hostFilter, searchFilter, responseModelFilter, keyNameFilter, outcomeFilter, resultCategoryFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, profileOptions, onBack,
  onOpenGroupInLogs, onOpenRequestInLogs,
  logCounts = EMPTY_ROUTE_COUNTS, statusCounts = EMPTY_STATUS_COUNTS, modelCounts = [],
  onRouteFilterChange, onStatusFilterChange, onSearchFilterChange, onResponseModelFilterChange, onDrilldownChange
}: LogSamplesPageProps) {
  useLogLivePauseShortcut(onToggleLivePaused);
  const drilldownRange = drilldown ? logDrilldownRange(drilldown) : null;
  const activePreset = activeLogTimePreset(drilldown);
  const pickerDates = useMemo(() => logDrilldownDateInputs(drilldown), [drilldown]);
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
    resultCategoryFilter !== undefined ? `结果类别：${requestResultCategoryLabel(resultCategoryFilter)}` : null,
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
    {onDrilldownChange && (
      <div className="logs-toolbar log-samples-filters" role="group" aria-label="样本快速筛选">
        <label className="logs-search">
          <span className="logs-search-label">搜索</span>
          <input
            className="logs-search-input"
            type="search"
            value={searchFilter}
            placeholder="模型 / 请求 ID / 档案 / 凭据 / 错误"
            title="可搜索请求 ID、模型、通道、方法、端点、上游 Host、档案、凭据、错误摘要、状态码与结果"
            aria-label="搜索样本日志"
            onChange={(event) => onSearchFilterChange?.(event.target.value)}
          />
        </label>
        <div className="logs-primary-filters" role="group" aria-label="通道与状态筛选">
          <CustomSelect
            label="通道"
            value={routeFilter}
            options={logRouteFilterOptions(logCounts)}
            onChange={(value) => onRouteFilterChange?.(value as "all" | RouteKind)}
          />
          <CustomSelect
            label="状态"
            value={statusFilter}
            options={logStatusFilterOptions(statusCounts)}
            onChange={(value) => onStatusFilterChange?.(value as "all" | LogStatusKind)}
          />
          <CustomSelect
            label="响应模型"
            value={responseModelFilter === undefined ? "all" : responseModelFilter ?? ""}
            options={modelFilterSelectOptions(
              modelCounts,
              responseModelFilter,
              (option) => option.total,
              modelCounts.reduce((total, option) => total + option.total, 0)
            )}
            onChange={(value) => onResponseModelFilterChange?.(value === "all" ? undefined : value === "" ? null : value)}
          />
        </div>
        <div className="logs-time-presets" role="group" aria-label="快捷时间范围">
          {LOG_TIME_PRESETS.map((preset) => {
            const active = activePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`logs-time-preset ${active ? "is-active" : ""}`}
                aria-pressed={active}
                onClick={() => onDrilldownChange(applyLogTimePreset(drilldown, preset, Date.now()))}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        <DateRangePicker
          from={pickerDates.from}
          to={pickerDates.to}
          triggerLabel={drilldown?.calendar_tz ? undefined : "选择日期"}
          active={Boolean(drilldown?.calendar_tz)}
          onApply={(from, to) => onDrilldownChange(applyLogDateRange(drilldown, from, to))}
        />
        <div className="log-error-filter-field">
          <span className="log-error-filter-label" aria-hidden="true" />
          <button
            className={`log-error-filter ${statusFilter === "error" ? "is-active" : ""}`}
            type="button"
            aria-pressed={statusFilter === "error"}
            onClick={() => onStatusFilterChange?.(statusFilter === "error" ? "all" : "error")}
          >
            <span className="log-error-filter-dot" aria-hidden="true" />
            {statusFilter === "error" ? "全部状态" : "只看错误"}
          </button>
        </div>
      </div>
    )}
    <p className="log-sample-scope">{scope || "未限定筛选条件"}。与请求日志共用筛选；更多高级筛选可返回请求日志调整。</p>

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
