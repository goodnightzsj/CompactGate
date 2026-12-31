import { useMemo, useState, type RefObject } from "react";
import type { StudioPage } from "../app-types.js";
import type { ClaudeScene, LogDrilldownFilter, LogStatsSnapshot, LogStatusKind, RouteKind } from "../../shared/types.js";
import { isClaudeScene } from "../../shared/claude-scheduling.js";
import { formatCompactMetricNumber, formatDurationMs, formatMetricNumber } from "../shared/format.js";
import {
  AnalyticsDistribution,
  AnalyticsEmptyState,
  AnalyticsLoadState,
  AnalyticsMetricGrid,
  AnalyticsPanel,
  AnalyticsRefreshStatus,
  AnalyticsSegmented,
  AnalyticsTokenBreakdownChart,
  RetainedRange,
  SortableHeader,
  cacheHitRate,
  cacheRate,
  profileFilterSelectOptions,
  profileRowLabel,
  ROUTE_FILTER_OPTIONS,
  SCENE_FILTER_OPTIONS,
  STATUS_FILTER_OPTIONS,
  type AnalyticsProfileOption
} from "./AnalyticsShared.js";
import { modelFilterSelectOptions } from "../shared/model-filter-options.js";
import {
  averageDurationMeta,
  cacheHitRateValue,
  compareSortValues,
  dateInputsToRange,
  defaultUsageDates,
  downloadUsageCsv,
  downloadUsageModelCsv,
  downloadUsageProfileCsv,
  formatGenerationSpeed,
  groupTrend,
  inputDate,
  nextSort,
  periodDeltaLabel,
  roundMetric,
  trendPeriodLogFilter,
  type AnalyticsGranularity,
  type AnalyticsRouteFilter,
  type AnalyticsSceneFilter,
  type AnalyticsStatusFilter,
  type AnalyticsSnapshotCache,
  type AnalyticsTrendPoint,
  type SortPreference,
  useLogStats
} from "./analytics-data.js";
import { DateRangePicker } from "./DateRangePicker.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import { CustomSelect } from "../shared/CustomSelect.js";

const TABLE_PAGE_SIZE = 24;

export type UsageModelSortKey =
  | "requests"
  | "error_requests"
  | "input_tokens"
  | "output_tokens"
  | "cache_read_tokens"
  | "cache_creation_tokens"
  | "cache_hit_rate"
  | "total_tokens"
  | "average_duration_ms"
  | "average_generation_tps";

/** Profile usage rows sort on the same metric keys as the model usage table. */
export type UsageProfileSortKey = UsageModelSortKey;

const DEFAULT_USAGE_PROFILE_SORT: SortPreference<UsageProfileSortKey> = { key: "requests", direction: "descending" };

export interface UsagePreferences {
  from: string;
  to: string;
  granularity: AnalyticsGranularity;
  endpointMeasure: "requests" | "total_tokens";
  /** Sort state of the model usage table; mirrored into `#usage?model_sort=&model_dir=`. */
  modelSort: SortPreference<UsageModelSortKey>;
  /** Route scope applied to every statistics query; mirrored into `#usage?route=`. */
  routeFilter: AnalyticsRouteFilter;
  /** Claude scene scope applied to every statistics query; mirrored into `#usage?scene=`. */
  sceneFilter?: AnalyticsSceneFilter;
  /** Routing profile scope applied to every statistics query; `undefined` = all, `null` = unrecorded, mirrored into `#usage?profile_id=`. */
  profileFilter?: string | null;
  /** Request status scope applied to every statistics query; mirrored into `#usage?status=`. */
  statusFilter?: AnalyticsStatusFilter;
  /** Effective response model scope applied to every statistics query; `undefined` = all, `null` = unknown model, mirrored into `#usage?model=`. */
  modelFilter?: string | null;
  /** Sort state of the profile usage table; mirrored into `#usage?profile_sort=&profile_dir=`. */
  profileSort?: SortPreference<UsageProfileSortKey>;
}

export function UsageAnalyticsPage({ preferences, onPreferencesChange, onNavigate, onOpenLogs, snapshot, profileOptions }: {
  preferences: UsagePreferences | null;
  onPreferencesChange: (preferences: UsagePreferences) => void;
  onNavigate: (page: StudioPage) => void;
  onOpenLogs: (filter: LogDrilldownFilter & { host?: string; endpoint?: string; scene?: ClaudeScene; route?: RouteKind; profile_id?: string | null; status?: LogStatusKind }) => void;
  snapshot?: RefObject<AnalyticsSnapshotCache<"usage"> | null>;
  profileOptions?: readonly AnalyticsProfileOption[];
}) {
  const defaults = useMemo(() => defaultUsageDates(), []);
  const fallback: UsagePreferences = {
    ...defaults,
    granularity: "day",
    endpointMeasure: "requests",
    modelSort: { key: "requests", direction: "descending" },
    routeFilter: "all"
  };
  const current: UsagePreferences = preferences ? { ...fallback, ...preferences } : fallback;
  const { from: fromDate, to: toDate, granularity, endpointMeasure, modelSort, routeFilter } = current;
  const statsRoute = routeFilter === "all" ? undefined : routeFilter;
  const sceneFilter = current.sceneFilter ?? "all";
  const statsScene = sceneFilter === "all" ? undefined : sceneFilter;
  const profileFilter = current.profileFilter;
  const statsProfile = profileFilter;
  const statusFilter = current.statusFilter ?? "all";
  const statsStatus = statusFilter === "all" ? undefined : statusFilter;
  const modelFilter = current.modelFilter;
  const statsModel = modelFilter;
  const profileSort = current.profileSort ?? DEFAULT_USAGE_PROFILE_SORT;
  const range = useMemo(() => dateInputsToRange(fromDate, toDate), [fromDate, toDate]);
  const [formError, setFormError] = useState<string | null>(null);
  const stats = useLogStats(range, { view: "usage", snapshot, compare: "previous", route: statsRoute, scene: statsScene, profileId: statsProfile, status: statsStatus, model: statsModel });
  const matchesSelectedRange = stats.data?.range.from === range.from && stats.data.range.to === range.to &&
    stats.data.range.calendar_tz === range.calendar_tz && stats.data.range.route === statsRoute &&
    stats.data.range.scene === statsScene && stats.data.range.profile_id === statsProfile &&
    stats.data.range.status === statsStatus && stats.data.range.model === statsModel;
  const trend = useMemo(
    () => stats.data ? groupTrend(stats.data, granularity) : [],
    [granularity, stats.data]
  );
  const sortedModels = useMemo(() => {
    if (!stats.data) return [];
    return stats.data.by_model
      .map((row, index) => ({ row, index }))
      .sort((left, right) => compareSortValues(
        usageSortValue(left.row, modelSort.key),
        usageSortValue(right.row, modelSort.key),
        modelSort.direction,
        left.index,
        right.index
      ))
      .map(({ row }) => row);
  }, [modelSort, stats.data]);
  const sortedProfiles = useMemo(() => {
    if (!stats.data) return [];
    return stats.data.by_profile
      .map((row, index) => ({ row, index }))
      .sort((left, right) => compareSortValues(
        usageSortValue(left.row, profileSort.key),
        usageSortValue(right.row, profileSort.key),
        profileSort.direction,
        left.index,
        right.index
      ))
      .map(({ row }) => row);
  }, [profileSort, stats.data]);
  const tableKey = `${stats.data?.range.from}/${stats.data?.range.to}/${stats.data?.range.calendar_tz}/${granularity}/${statsRoute ?? "all"}/${statsScene ?? "all"}/${statsProfile === undefined ? "all" : statsProfile ?? "none"}/${statsStatus ?? "all"}/${statsModel === undefined ? "all" : statsModel === null ? "none" : statsModel}`;
  const previous = stats.data?.previous?.summary ?? null;
  const tokenDelta = periodDeltaLabel(stats.data?.summary.total_tokens ?? 0, previous?.total_tokens);
  const requestDelta = periodDeltaLabel(stats.data?.summary.requests ?? 0, previous?.requests);
  const [tablePosition, setTablePosition] = useState({ key: "", page: 0 });
  const pageCount = Math.max(1, Math.ceil(trend.length / TABLE_PAGE_SIZE));
  const tablePage = tablePosition.key === tableKey ? Math.min(tablePosition.page, pageCount - 1) : 0;
  const selectTablePage = (page: number) => setTablePosition({ key: tableKey, page });

  function applyRange(from: string, to: string) {
    try {
      dateInputsToRange(from, to);
      onPreferencesChange({ ...current, from, to });
      setFormError(null);
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : "日期范围无效。");
    }
  }

  function toggleModelSort(key: UsageModelSortKey) {
    onPreferencesChange({ ...current, modelSort: nextSort(current.modelSort, key) });
  }

  function toggleProfileSort(key: UsageProfileSortKey) {
    onPreferencesChange({ ...current, profileSort: nextSort(profileSort, key) });
  }

  function openTrendPeriod(point: AnalyticsTrendPoint) {
    if (!stats.data) return;
    onOpenLogs(trendPeriodLogFilter(point, granularity, stats.data.range));
  }

  return (
    <>
      <div className="page-header analytics-page-header">
        <div>
          <p className="eyebrow">用量</p>
          <h2>保留日志用量</h2>
        </div>
        <div className="analytics-header-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!matchesSelectedRange || trend.length === 0}
            onClick={() => downloadUsageCsv(trend)}
          >
            导出 CSV
          </button>
          <button type="button" className="btn btn-sm analytics-refresh" disabled={stats.loading} onClick={stats.refresh}>{stats.loading ? "刷新中..." : "刷新"}</button>
          <CopyActionButton
            className="analytics-copy-link"
            ariaLabel="复制当前用量视图链接"
            idleText="复制视图链接"
            copiedText="已复制"
            copiedStatus="已复制用量视图链接"
            getText={() => window.location.href}
          />
          <button type="button" className="btn btn-sm" disabled={!stats.data}
            onClick={() => stats.data && onOpenLogs(stats.data.range)}>查看该统计范围日志</button>
        </div>
      </div>

      <div className="usage-filter-bar">
        <DateRangePicker from={fromDate} to={toDate} onApply={applyRange} />
        <div className="usage-granularity-field">
          <span>粒度</span>
          <div className="analytics-segmented" role="group" aria-label="用量粒度">
            <button
              type="button"
              className={granularity === "hour" ? "is-active" : ""}
              aria-pressed={granularity === "hour"}
              onClick={() => onPreferencesChange({ ...current, granularity: "hour" })}
            >
              小时
            </button>
            <button
              type="button"
              className={granularity === "day" ? "is-active" : ""}
              aria-pressed={granularity === "day"}
              onClick={() => onPreferencesChange({ ...current, granularity: "day" })}
            >
              天
            </button>
          </div>
        </div>
        <div className="usage-route-field">
          <span>通道</span>
          <AnalyticsSegmented
            label="通道筛选"
            value={routeFilter}
            options={ROUTE_FILTER_OPTIONS}
            onChange={(routeFilter) => onPreferencesChange({ ...current, routeFilter })}
          />
        </div>
        <CustomSelect
          label="状态"
          value={statusFilter}
          options={[...STATUS_FILTER_OPTIONS]}
          onChange={(value) => onPreferencesChange({ ...current, statusFilter: value === "normal" || value === "error" ? value : "all" })}
        />
        <CustomSelect
          label="响应模型"
          className="analytics-model-filter"
          value={modelFilter === undefined ? "all" : modelFilter ?? ""}
          options={modelFilterSelectOptions(stats.data?.model_options ?? stats.data?.by_model, modelFilter, (option) => option.requests)}
          onChange={(value) => onPreferencesChange({ ...current, modelFilter: value === "all" ? undefined : value === "" ? null : value })}
        />
        <CustomSelect
          label="Claude 场景"
          value={sceneFilter}
          options={[...SCENE_FILTER_OPTIONS]}
          onChange={(value) => onPreferencesChange({ ...current, sceneFilter: isClaudeScene(value) ? value : "all" })}
        />
        <CustomSelect
          label="档案"
          value={profileFilter === undefined ? "all" : profileFilter ?? ""}
          options={profileFilterSelectOptions(profileOptions, profileFilter)}
          onChange={(value) => onPreferencesChange({ ...current, profileFilter: value === "all" ? undefined : value === "" ? null : value })}
        />
      </div>

      {formError && <div className="error-banner" role="alert">{formError}</div>}
      <AnalyticsLoadState loading={stats.loading && !stats.data} error={stats.error} />
      <AnalyticsRefreshStatus loading={stats.loading} error={stats.error} generatedAt={stats.data?.generated_at ?? null} />
      {stats.data && !matchesSelectedRange && (
        <p className="usage-range-notice" role="status">
          当前显示 {inputDate(new Date(stats.data.range.from))} — {inputDate(new Date(Date.parse(stats.data.range.to) - 1))} 的上次统计；所选范围加载完成后可导出。
        </p>
      )}

      {stats.data && (
        <>
          <section className="usage-metric-grid" aria-label="用量摘要">
            <AnalyticsMetricGrid items={[
            {
              label: "总 Token",
              value: formatCompactMetricNumber(stats.data.summary.total_tokens),
              exactValue: formatMetricNumber(stats.data.summary.total_tokens),
              meta: (
                <>
                  <span>{`${formatCompactMetricNumber(stats.data.summary.usage_observed_requests)} 条有用量`}</span>
                  {tokenDelta !== null && <span className="analytics-metric-delta">{tokenDelta}</span>}
                </>
              ),
              tone: "is-token"
            },
            {
              label: "缓存率",
              value: cacheRate(stats.data),
              meta: `${formatCompactMetricNumber(stats.data.summary.cache_read_tokens)} 读取`,
              tone: "is-cache"
            },
            {
              label: "请求",
              value: formatCompactMetricNumber(stats.data.summary.requests),
              exactValue: formatMetricNumber(stats.data.summary.requests),
              meta: (
                <>
                  <span>{`${formatCompactMetricNumber(stats.data.summary.error_requests)} 错误`}</span>
                  {requestDelta !== null && <span className="analytics-metric-delta">{requestDelta}</span>}
                </>
              ),
              tone: "is-request"
            },
            {
              label: "总输入",
              value: formatCompactMetricNumber(stats.data.summary.input_tokens),
              exactValue: formatMetricNumber(stats.data.summary.input_tokens),
              meta: "含缓存输入"
            },
            {
              label: "输出",
              value: formatCompactMetricNumber(stats.data.summary.output_tokens),
              exactValue: formatMetricNumber(stats.data.summary.output_tokens),
              meta: `${formatCompactMetricNumber(stats.data.summary.reasoning_tokens)} 推理`
            },
            {
              label: "缓存读取",
              value: formatCompactMetricNumber(stats.data.summary.cache_read_tokens),
              exactValue: formatMetricNumber(stats.data.summary.cache_read_tokens),
              meta: "已复用输入"
            },
            {
              label: "缓存创建",
              value: formatCompactMetricNumber(stats.data.summary.cache_creation_tokens),
              exactValue: formatMetricNumber(stats.data.summary.cache_creation_tokens),
              meta: "新增缓存输入"
            }
            ]} />
          </section>

          {stats.data.summary.requests === 0 ? (
            <AnalyticsEmptyState hasRetainedLogs={stats.data.retained_range.oldest_at !== null} onNavigate={onNavigate} />
          ) : <div className="usage-data-grid">
          <AnalyticsPanel title="Token 趋势" meta={granularity === "hour" ? "按小时" : "按天"}>
            <AnalyticsTokenBreakdownChart points={trend} onOpenPeriodLogs={openTrendPeriod} />
          </AnalyticsPanel>

          <AnalyticsPanel title="时段明细" className="usage-period-panel" meta={`${trend.length} 个${granularity === "hour" ? "小时" : "日期"} · CSV 包含全部时段 · 点击时段查看日志`}
            actions={pageCount > 1 && <div className="analytics-pagination" role="group" aria-label="时段明细分页">
              <button className="btn btn-sm" type="button" disabled={tablePage === 0} onClick={() => selectTablePage(tablePage - 1)} aria-label="上一页时段">←</button>
              <select className="input" aria-label="时段页码" value={tablePage} onChange={(event) => selectTablePage(Number(event.target.value))}>
                {Array.from({ length: pageCount }, (_, page) => <option key={page} value={page}>第 {page + 1} / {pageCount} 页</option>)}
              </select>
              <button className="btn btn-sm" type="button" disabled={tablePage === pageCount - 1} onClick={() => selectTablePage(tablePage + 1)} aria-label="下一页时段">→</button>
            </div>}>
            <div className="analytics-table-scroll" role="region" aria-label="时段数据，可横向滚动" tabIndex={0}>
              <table className="analytics-table analytics-usage-table">
                <thead>
                  <tr>
                    <th scope="col">时段</th>
                    <th scope="col">请求</th>
                    <th scope="col">错误</th>
                    <th scope="col">输入</th>
                    <th scope="col">输出</th>
                    <th scope="col">缓存读取</th>
                    <th scope="col">缓存创建</th>
                    <th scope="col">总 Token</th>
                  </tr>
                </thead>
                <tbody>
                  {trend.slice(tablePage * TABLE_PAGE_SIZE, (tablePage + 1) * TABLE_PAGE_SIZE).map((point) => (
                    <tr key={point.key}>
                      <td>
                        <button type="button" className="analytics-drilldown"
                          aria-label={`查看 ${point.label} 的请求日志`}
                          onClick={() => onOpenLogs(trendPeriodLogFilter(point, granularity, stats.data!.range))}>
                          <time dateTime={point.key}>{point.label} ↗</time>
                        </button>
                      </td>
                      <td>{formatMetricNumber(point.requests)}</td>
                      <td className={point.error_requests > 0 ? "is-error" : ""}>
                        {formatMetricNumber(point.error_requests)}
                      </td>
                      <td>{formatMetricNumber(point.input_tokens)}</td>
                      <td>{formatMetricNumber(point.output_tokens)}</td>
                      <td>{formatMetricNumber(point.cache_read_tokens)}</td>
                      <td>{formatMetricNumber(point.cache_creation_tokens)}</td>
                      <td><strong>{formatMetricNumber(point.total_tokens)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </AnalyticsPanel>

          <AnalyticsPanel
            title="档案用量"
            className="usage-profile-usage-panel"
            meta="请求量 Top 12 · 含未记录档案 · Token 构成 / 缓存命中率 / 平均耗时 / 生成速度 · 点击表头排序 · 点击档案查看日志"
            actions={stats.data.by_profile.length === 0 ? undefined : (
              <button type="button" className="btn btn-sm" aria-label="导出档案用量 CSV"
                onClick={() => downloadUsageProfileCsv(sortedProfiles)}>导出 CSV</button>
            )}
          >
            {stats.data.by_profile.length === 0 ? (
              <div className="analytics-inline-empty">暂无档案用量数据</div>
            ) : (
              <div className="analytics-table-scroll">
                <table className="analytics-table">
                  <thead>
                    <tr>
                      <th scope="col">档案</th>
                      <SortableHeader label="请求" sortKey="requests" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="错误" sortKey="error_requests" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="输入" sortKey="input_tokens" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="输出" sortKey="output_tokens" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="缓存读取" sortKey="cache_read_tokens" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="缓存创建" sortKey="cache_creation_tokens" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="缓存命中率" sortKey="cache_hit_rate" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="总 Token" sortKey="total_tokens" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="平均耗时" sortKey="average_duration_ms" sort={profileSort} onSort={toggleProfileSort} />
                      <SortableHeader label="生成速度" sortKey="average_generation_tps" sort={profileSort} onSort={toggleProfileSort} />
                    </tr>
                  </thead>
                  <tbody>
                    {sortedProfiles.map((row, index) => {
                      const label = profileRowLabel(profileOptions, row.profile_id, row.profile_name);
                      return (
                        <tr key={row.profile_id ?? `unrecorded-${index}`}>
                          <td><button type="button" className="analytics-drilldown"
                            aria-label={`查看 ${label} 的请求日志`}
                            onClick={() => onOpenLogs({ ...stats.data!.range, profile_id: row.profile_id })}>
                            <span title={label}>{label} ↗</span>
                          </button></td>
                          <td>{formatMetricNumber(row.requests)}</td>
                          <td className={row.error_requests > 0 ? "is-error" : undefined}>
                            {formatMetricNumber(row.error_requests)}
                          </td>
                          <td>{formatMetricNumber(row.input_tokens)}</td>
                          <td>{formatMetricNumber(row.output_tokens)}</td>
                          <td>{formatMetricNumber(row.cache_read_tokens)}</td>
                          <td>{formatMetricNumber(row.cache_creation_tokens)}</td>
                          <td>{cacheHitRate(row.input_tokens, row.cache_read_tokens)}</td>
                          <td><strong>{formatMetricNumber(row.total_tokens)}</strong></td>
                          <td>{formatDurationMs(roundMetric(row.average_duration_ms))}</td>
                          <td>{formatGenerationSpeed(row.average_generation_tps)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </AnalyticsPanel>

          <AnalyticsPanel
            title="模型用量"
            className="usage-model-usage-panel"
            meta="请求量 Top 12 · Token 构成 / 缓存命中率 / 平均耗时 / 生成速度 · 点击表头排序 · 点击模型查看日志"
            actions={stats.data.by_model.length === 0 ? undefined : (
              <button type="button" className="btn btn-sm" aria-label="导出模型用量 CSV"
                onClick={() => downloadUsageModelCsv(sortedModels)}>导出 CSV</button>
            )}
          >
            {stats.data.by_model.length === 0 ? (
              <div className="analytics-inline-empty">暂无模型用量数据</div>
            ) : (
              <div className="analytics-table-scroll">
                <table className="analytics-table">
                  <thead>
                    <tr>
                      <th scope="col">响应模型</th>
                      <SortableHeader label="请求" sortKey="requests" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="错误" sortKey="error_requests" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="输入" sortKey="input_tokens" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="输出" sortKey="output_tokens" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="缓存读取" sortKey="cache_read_tokens" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="缓存创建" sortKey="cache_creation_tokens" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="缓存命中率" sortKey="cache_hit_rate" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="总 Token" sortKey="total_tokens" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="平均耗时" sortKey="average_duration_ms" sort={modelSort} onSort={toggleModelSort} />
                      <SortableHeader label="生成速度" sortKey="average_generation_tps" sort={modelSort} onSort={toggleModelSort} />
                    </tr>
                  </thead>
                  <tbody>
                    {sortedModels.map((row, index) => (
                      <tr key={`${row.model ?? "unknown"}-${index}`}>
                        <td><button type="button" className="analytics-drilldown"
                          aria-label={`查看 ${row.model ?? "未识别模型"} 的请求日志`}
                          onClick={() => onOpenLogs({ ...stats.data!.range, model: row.model })}>
                          <code title={row.model ?? "未识别模型"}>{row.model ?? "未识别模型"} ↗</code>
                        </button></td>
                        <td>{formatMetricNumber(row.requests)}</td>
                        <td className={row.error_requests > 0 ? "is-error" : undefined}>
                          {formatMetricNumber(row.error_requests)}
                        </td>
                        <td>{formatMetricNumber(row.input_tokens)}</td>
                        <td>{formatMetricNumber(row.output_tokens)}</td>
                        <td>{formatMetricNumber(row.cache_read_tokens)}</td>
                        <td>{formatMetricNumber(row.cache_creation_tokens)}</td>
                        <td>{cacheHitRate(row.input_tokens, row.cache_read_tokens)}</td>
                        <td><strong>{formatMetricNumber(row.total_tokens)}</strong></td>
                        <td>{formatDurationMs(roundMetric(row.average_duration_ms))}</td>
                        <td>{formatGenerationSpeed(row.average_generation_tps)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </AnalyticsPanel>

          <AnalyticsPanel
            title="端点分布"
            className="usage-endpoint-panel"
            meta="请求量 Top 8 · 占当前范围 · 点击查看该端点日志"
            actions={(
              <AnalyticsSegmented
                label="端点分布度量"
                value={endpointMeasure}
                options={[
                  { value: "requests", label: "请求" },
                  { value: "total_tokens", label: "Token" }
                ]}
                onChange={(endpointMeasure) => onPreferencesChange({ ...current, endpointMeasure })}
              />
            )}
          >
            <AnalyticsDistribution total={stats.data.summary[endpointMeasure]} rows={stats.data.by_endpoint.map((row) => ({
              label: row.endpoint,
              value: row[endpointMeasure],
              meta: [
                endpointMeasure === "requests"
                  ? `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`
                  : `${formatCompactMetricNumber(row.requests)} 请求 · ${formatCompactMetricNumber(row.error_requests)} 错误`,
                averageDurationMeta(row.average_duration_ms)
              ].filter(Boolean).join(" · "),
              onOpenLogs: () => onOpenLogs({ ...stats.data!.range, endpoint: row.endpoint })
            }))} />
          </AnalyticsPanel>
          </div>}

          <RetainedRange stats={stats.data} />
        </>
      )}
    </>
  );
}

type UsageSortRow = Pick<LogStatsSnapshot["by_model"][number],
  | "requests" | "error_requests" | "input_tokens" | "output_tokens" | "cache_read_tokens"
  | "cache_creation_tokens" | "total_tokens" | "average_duration_ms" | "average_generation_tps">;

function usageSortValue(row: UsageSortRow, key: UsageModelSortKey): number | null {
  switch (key) {
    case "requests": return row.requests;
    case "error_requests": return row.error_requests;
    case "input_tokens": return row.input_tokens;
    case "output_tokens": return row.output_tokens;
    case "cache_read_tokens": return row.cache_read_tokens;
    case "cache_creation_tokens": return row.cache_creation_tokens;
    case "cache_hit_rate": return cacheHitRateValue(row.input_tokens, row.cache_read_tokens);
    case "total_tokens": return row.total_tokens;
    case "average_duration_ms": return row.average_duration_ms;
    case "average_generation_tps": return row.average_generation_tps;
  }
}
