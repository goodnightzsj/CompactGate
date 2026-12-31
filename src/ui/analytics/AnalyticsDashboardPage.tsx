import { useMemo, useState, type RefObject } from "react";
import type { StudioPage } from "../app-types.js";
import type { ClaudeScene, LogDrilldownFilter, LogSearchRecoveryFilter, LogStatsSnapshot, LogStatusKind, RequestResultCategory, RouteKind, StreamOutcome } from "../../shared/types.js";
import { CLAUDE_SCENE_LABELS, isClaudeScene } from "../../shared/claude-scheduling.js";
import { streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { requestResultCategoryLabel } from "../../shared/result-category.js";
import { routeLabel } from "../../shared/route-meta.js";
import { DAY_MS } from "../../shared/log-range.js";
import {
  formatCompactMetricNumber,
  formatDurationMs,
  formatMetricNumber
} from "../shared/format.js";
import { DateRangePicker } from "./DateRangePicker.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import { CustomSelect } from "../shared/CustomSelect.js";
import { AnalyticsSceneTrendChart } from "./AnalyticsSceneTrend.js";
import {
  AnalyticsDistribution,
  AnalyticsDurationHistogram,
  AnalyticsEmptyState,
  AnalyticsHourProfile,
  AnalyticsLoadState,
  AnalyticsMetricGrid,
  AnalyticsPanel,
  AnalyticsModelSpeed,
  AnalyticsRefreshStatus,
  AnalyticsSearchRecovery,
  AnalyticsSegmented,
  AnalyticsSlowestRequests,
  AnalyticsSpeedHistogram,
  AnalyticsTrendChart,
  SortableHeader,
  cacheHitRate,
  durationPair,
  speedPair,
  RetainedRange,
  ROUTE_FILTER_OPTIONS,
  SCENE_FILTER_OPTIONS,
  STATUS_FILTER_OPTIONS,
  profileFilterLabel,
  profileFilterSelectOptions,
  profileRowLabel,
  type AnalyticsProfileOption
} from "./AnalyticsShared.js";
import { modelFilterSelectOptions } from "../shared/model-filter-options.js";
import {
  averageDurationMeta,
  cacheHitRateValue,
  compareSortValues,
  dateInputsToRange,
  defaultUsageDates,
  distributionRow,
  downloadDistributionCsv,
  downloadEndpointLatencyCsv,
  downloadHourProfileCsv,
  downloadModelLatencyCsv,
  downloadModelPathCsv,
  downloadProfileDistributionCsv,
  downloadSceneTrendCsv,
  downloadSearchRecoveryCsv,
  downloadTrendCsv,
  formatGenerationSpeed,
  groupSceneTrend,
  groupTrend,
  hourlyProfile,
  nextSort,
  parseInputDate,
  percentChangeLabel,
  periodDeltaLabel,
  platformBreakdown,
  roundMetric,
  trendBucketRange,
  trendPeriodLogFilter,
  type AnalyticsGranularity,
  type AnalyticsStatusFilter,
  type AnalyticsTrendPoint,
  type AnalyticsPreset,
  type AnalyticsRange,
  type AnalyticsRouteFilter,
  type AnalyticsSceneFilter,
  type AnalyticsSnapshotCache,
  type SortPreference,
  useLogStats
} from "./analytics-data.js";

const PRESETS: Array<{ value: AnalyticsPreset; label: string }> = [
  { value: "24h", label: "24 小时" },
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" }
];

const SOURCE_OPTIONS = [
  { value: "platform", label: "平台" },
  { value: "host", label: "Host" }
] as const;
const MEASURE_OPTIONS = [
  { value: "requests", label: "请求" },
  { value: "total_tokens", label: "Token" }
] as const;
const LATENCY_TREND_OPTIONS = [
  { value: "average", label: "平均" },
  { value: "p50", label: "P50" },
  { value: "p95", label: "P95" }
] as const;

type SourceDimension = typeof SOURCE_OPTIONS[number]["value"];
type DistributionMeasure = typeof MEASURE_OPTIONS[number]["value"];
export type LatencyTrendStat = typeof LATENCY_TREND_OPTIONS[number]["value"];
export type ModelSortKey =
  | "requests"
  | "error_requests"
  | "average_duration_ms"
  | "average_first_token_ms"
  | "average_post_first_token_ms"
  | "duration_p50_ms"
  | "duration_p95_ms"
  | "first_token_p50_ms"
  | "first_token_p95_ms"
  | "post_first_token_p50_ms"
  | "post_first_token_p95_ms";
/** Endpoint latency rows expose the same numeric columns as the model latency table. */
export type EndpointSortKey = ModelSortKey;
export type ModelPathSortKey = "requests" | "error_requests" | "cache_hit_rate" | "total_tokens" | "average_duration_ms";

export interface AnalyticsPreferences {
  preset: AnalyticsPreset;
  sourceDimension: SourceDimension;
  sourceMeasure: DistributionMeasure;
  modelMeasure: DistributionMeasure;
  /** Local calendar days (YYYY-MM-DD) that take over the window while set. */
  customRange: { from: string; to: string } | null;
  /** Statistic plotted by the duration trend chart: mean, P50 or P95. */
  latencyTrend: LatencyTrendStat;
  /** Statistic plotted by the generation-speed trend chart: mean, P50 or P95. */
  speedTrend: LatencyTrendStat;
  /** Sort state of the model latency table; mirrored into `#analytics?sort=&dir=`. */
  modelSort: SortPreference<ModelSortKey>;
  /** Sort state of the model path table; mirrored into `#analytics?path_sort=&path_dir=`. */
  modelPathSort: SortPreference<ModelPathSortKey>;
  /** Sort state of the endpoint latency table; mirrored into `#analytics?endpoint_sort=&endpoint_dir=`. */
  endpointSort: SortPreference<EndpointSortKey>;
  /** Route scope applied to every statistics query; mirrored into `#analytics?route=`. */
  routeFilter: AnalyticsRouteFilter;
  /** Claude scene scope applied to every statistics query; mirrored into `#analytics?scene=`. */
  sceneFilter?: AnalyticsSceneFilter;
  /** Routing profile scope applied to every statistics query; `undefined` = all, `null` = unrecorded, mirrored into `#analytics?profile_id=`. */
  profileFilter?: string | null;
  /** Request status scope applied to every statistics query; mirrored into `#analytics?status=`. */
  statusFilter?: AnalyticsStatusFilter;
  /** Effective response model scope applied to every statistics query; `undefined` = all, `null` = unknown model, mirrored into `#analytics?model=`. */
  modelFilter?: string | null;
}

const DEFAULT_PREFERENCES: AnalyticsPreferences = {
  preset: "24h",
  sourceDimension: "platform",
  sourceMeasure: "requests",
  modelMeasure: "requests",
  customRange: null,
  latencyTrend: "average",
  speedTrend: "average",
  modelSort: { key: "requests", direction: "descending" },
  modelPathSort: { key: "requests", direction: "descending" },
  endpointSort: { key: "requests", direction: "descending" },
  routeFilter: "all"
};

export function AnalyticsDashboardPage({ preferences, onPreferencesChange, onNavigate, onOpenLogs, onOpenLog, snapshot, profileOptions }: {
  preferences: AnalyticsPreferences | null;
  onPreferencesChange: (preferences: AnalyticsPreferences) => void;
  onNavigate: (page: StudioPage) => void;
  onOpenLogs: (filter: LogDrilldownFilter & { host?: string; search?: string; keyName?: string | null; outcome?: StreamOutcome | null; resultCategory?: RequestResultCategory | null; endpoint?: string; statusCode?: number; errorSummary?: string; minDurationMs?: number; maxDurationMs?: number; minFirstTokenMs?: number; maxFirstTokenMs?: number; minPostFirstTokenMs?: number; maxPostFirstTokenMs?: number; minGenerationTps?: number; maxGenerationTps?: number; searchRecovery?: LogSearchRecoveryFilter; scene?: ClaudeScene; route?: RouteKind; profile_id?: string | null; status?: LogStatusKind }) => void;
  onOpenLog?: (requestId: string) => void;
  snapshot?: RefObject<AnalyticsSnapshotCache | null>;
  profileOptions?: readonly AnalyticsProfileOption[];
}) {
  const current: AnalyticsPreferences = preferences ? { ...DEFAULT_PREFERENCES, ...preferences } : DEFAULT_PREFERENCES;
  const { preset, sourceDimension, sourceMeasure, modelMeasure, latencyTrend, speedTrend, modelSort, modelPathSort, endpointSort, routeFilter } = current;
  const statsRoute = routeFilter === "all" ? undefined : routeFilter;
  const sceneFilter = current.sceneFilter ?? "all";
  const statsScene = sceneFilter === "all" ? undefined : sceneFilter;
  const profileFilter = current.profileFilter;
  const statsProfile = profileFilter;
  const profileScopeLabel = statsProfile === undefined ? null : profileFilterLabel(profileOptions, statsProfile);
  const statusFilter = current.statusFilter ?? "all";
  const statsStatus = statusFilter === "all" ? undefined : statusFilter;
  const statusScopeLabel = statsStatus ? `状态：${statsStatus === "error" ? "错误" : "正常"}` : null;
  const modelFilter = current.modelFilter;
  const statsModel = modelFilter;
  const modelScopeLabel = statsModel === undefined ? null : `响应模型：${statsModel ?? "未识别模型"}`;
  const scopeParts = [
    statsRoute ? `${routeLabel(statsRoute)} 通道` : null,
    statsScene ? `Claude 场景：${CLAUDE_SCENE_LABELS[statsScene]}` : null,
    profileScopeLabel !== null ? `档案：${profileScopeLabel}` : null,
    statusScopeLabel,
    modelScopeLabel
  ].filter(Boolean);
  const scopeHint = scopeParts.length === 0
    ? null
    : profileScopeLabel !== null || statusScopeLabel !== null || modelScopeLabel !== null
      ? `仅统计 ${scopeParts.join(" · ")} · 下钻日志自动带上筛选`
      : statsRoute && statsScene
        ? `仅统计 ${routeLabel(statsRoute)} 通道 · Claude 场景：${CLAUDE_SCENE_LABELS[statsScene]} · 下钻日志自动带上筛选`
        : statsRoute
          ? `仅统计 ${routeLabel(statsRoute)} 通道 · 下钻日志自动带上通道筛选`
          : statsScene
            ? `仅统计 Claude 场景：${CLAUDE_SCENE_LABELS[statsScene]} · 下钻日志自动带上场景筛选`
            : null;
  const defaultDates = useMemo(() => defaultUsageDates(), []);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const customFrom = current.customRange?.from ?? null;
  const customTo = current.customRange?.to ?? null;
  const customRange = useMemo(() => {
    if (customFrom === null || customTo === null) return null;
    try {
      return { from: customFrom, to: customTo, range: dateInputsToRange(customFrom, customTo) };
    } catch {
      return null;
    }
  }, [customFrom, customTo]);
  const stats = useLogStats(customRange?.range ?? preset, { includeOverview: true, transitionUpdates: true, snapshot, compare: "previous", route: statsRoute, scene: statsScene, profileId: statsProfile, status: statsStatus, model: statsModel });
  const displayedPreset = stats.preset ?? (customRange ? null : preset);
  const granularity: AnalyticsGranularity = displayedPreset === "24h"
    ? "hour"
    : displayedPreset === null && customRange
      ? customRangeGranularity(customRange.range)
      : "day";
  const trend = useMemo(
    () => stats.data ? groupTrend(stats.data, granularity) : [],
    [granularity, stats.data]
  );
  const platforms = useMemo(
    () => stats.data ? platformBreakdown(stats.data.by_route) : [],
    [stats.data]
  );
  const hourProfile = useMemo(
    () => stats.data ? hourlyProfile(stats.data.trend) : [],
    [stats.data]
  );
  const sceneTrend = useMemo(
    () => stats.data ? groupSceneTrend(stats.data, granularity) : [],
    [granularity, stats.data]
  );
  // Scene-trend buckets build their own range instead of spreading `range`;
  // carry the non-scene scope along so bucket counts and log rows agree.
  const rangeScope = stats.data ? {
    ...(stats.data.range.route ? { route: stats.data.range.route } : {}),
    ...(stats.data.range.profile_id !== undefined ? { profile_id: stats.data.range.profile_id } : {}),
    ...(stats.data.range.status ? { status: stats.data.range.status } : {}),
    ...(stats.data.range.model !== undefined ? { model: stats.data.range.model } : {})
  } : {};
  const openTrendPeriod = (point: AnalyticsTrendPoint) => {
    if (!stats.data) return;
    onOpenLogs(trendPeriodLogFilter(point, granularity, stats.data.range));
  };
  const sortedModels = useMemo(() => {
    if (!stats.data) return [];
    return stats.data.by_model
      .map((row, index) => ({ row, index }))
      .sort((left, right) => compareSortValues(
        modelSortValue(left.row, modelSort.key),
        modelSortValue(right.row, modelSort.key),
        modelSort.direction,
        left.index,
        right.index
      ))
      .map(({ row }) => row);
  }, [modelSort, stats.data]);
  const sortedModelMappings = useMemo(() => {
    if (!stats.data) return [];
    return stats.data.model_mappings
      .map((row, index) => ({ row, index }))
      .sort((left, right) => compareSortValues(
        modelPathSortValue(left.row, modelPathSort.key),
        modelPathSortValue(right.row, modelPathSort.key),
        modelPathSort.direction,
        left.index,
        right.index
      ))
      .map(({ row }) => row);
  }, [modelPathSort, stats.data]);
  const sortedEndpoints = useMemo(() => {
    if (!stats.data) return [];
    return stats.data.by_endpoint
      .map((row, index) => ({ row, index }))
      .sort((left, right) => compareSortValues(
        endpointSortValue(left.row, endpointSort.key),
        endpointSortValue(right.row, endpointSort.key),
        endpointSort.direction,
        left.index,
        right.index
      ))
      .map(({ row }) => row);
  }, [endpointSort, stats.data]);
  const rangeLabel = displayedPreset !== null
    ? PRESETS.find((item) => item.value === displayedPreset)?.label ?? "所选范围"
    : customRange ? customRangeLabel(customRange.from, customRange.to) : "所选范围";
  const previous = stats.data?.previous?.summary ?? null;
  const summary = stats.data?.summary ?? null;
  const requestsDelta = periodDeltaLabel(stats.data?.summary.requests ?? 0, previous?.requests);
  const errorsDelta = periodDeltaLabel(stats.data?.summary.error_requests ?? 0, previous?.error_requests);
  const tokensDelta = periodDeltaLabel(stats.data?.summary.total_tokens ?? 0, previous?.total_tokens);
  const firstTokenDelta = latencyDeltaLabel(
    summary?.first_token_p50_ms, summary?.first_token_p95_ms,
    previous?.first_token_p50_ms, previous?.first_token_p95_ms
  );
  const durationDelta = latencyDeltaLabel(
    summary?.duration_p50_ms, summary?.duration_p95_ms,
    previous?.duration_p50_ms, previous?.duration_p95_ms
  );
  const postFirstTokenDelta = latencyDeltaLabel(
    summary?.post_first_token_p50_ms, summary?.post_first_token_p95_ms,
    previous?.post_first_token_p50_ms, previous?.post_first_token_p95_ms
  );
  const generationDelta = latencyDeltaLabel(
    summary?.generation_p50_tps, summary?.generation_p95_tps,
    previous?.generation_p50_tps, previous?.generation_p95_tps
  );
  const oneMinute = stats.data?.overview?.recent.one_minute;
  const fiveMinutes = stats.data?.overview?.recent.five_minutes;
  // A failed refresh may leave yesterday's sample visible after midnight.
  const dayLabel = overviewDayLabel(stats.data?.overview?.today.from ?? null);

  function applyCustomRange(from: string, to: string) {
    try {
      dateInputsToRange(from, to);
      onPreferencesChange({ ...current, customRange: { from, to } });
      setRangeError(null);
    } catch (cause) {
      setRangeError(cause instanceof Error ? cause.message : "日期范围无效。");
    }
  }

  function toggleModelSort(key: ModelSortKey) {
    onPreferencesChange({ ...current, modelSort: nextSort(current.modelSort, key) });
  }

  function toggleModelPathSort(key: ModelPathSortKey) {
    onPreferencesChange({ ...current, modelPathSort: nextSort(current.modelPathSort, key) });
  }

  function toggleEndpointSort(key: EndpointSortKey) {
    onPreferencesChange({ ...current, endpointSort: nextSort(current.endpointSort, key) });
  }

  const data = stats.data;
  const latencyMetrics = data ? (
    <section className="analytics-metric-section analytics-latency-metrics" aria-labelledby="analytics-latency-heading">
      <div className="analytics-metric-section-header">
        <h3 id="analytics-latency-heading">响应耗时与生成速度</h3>
        <span>近 5 分钟与所选范围 · P50 / P95、平均值与上期变化</span>
      </div>
      <AnalyticsMetricGrid items={[
        {
          label: "近 5 分钟首响应 P50 / P95",
          value: durationPair(
            fiveMinutes?.first_token_p50_ms ?? null,
            fiveMinutes?.first_token_p95_ms ?? null
          ),
          meta: `样本 ${fiveMinutes?.first_token_samples ?? 0} · 平均 ${formatDurationMs(roundMetric(fiveMinutes?.average_first_token_ms ?? null))} · 首个响应数据块，非首个生成 Token`
        },
        {
          label: "近 5 分钟总耗时 P50 / P95",
          value: durationPair(
            fiveMinutes?.duration_p50_ms ?? null,
            fiveMinutes?.duration_p95_ms ?? null
          ),
          meta: `样本 ${fiveMinutes?.duration_samples ?? 0} · 平均 ${formatDurationMs(roundMetric(fiveMinutes?.average_duration_ms ?? null))}`
        },
        {
          label: "近 5 分钟首响应后 P50 / P95",
          value: durationPair(
            fiveMinutes?.post_first_token_p50_ms ?? null,
            fiveMinutes?.post_first_token_p95_ms ?? null
          ),
          meta: `样本 ${fiveMinutes?.post_first_token_samples ?? 0} · 平均 ${formatDurationMs(roundMetric(fiveMinutes?.average_post_first_token_ms ?? null))} · 总耗时 − 首响应`
        },
        {
          label: `${rangeLabel}首响应 P50 / P95`,
          value: durationPair(
            data.summary.first_token_p50_ms,
            data.summary.first_token_p95_ms
          ),
          meta: (
            <>
              <span>{`样本 ${data.summary.first_token_samples} · 平均 ${formatDurationMs(roundMetric(data.summary.average_first_token_ms))} · 首个响应数据块，非首个生成 Token`}</span>
              {firstTokenDelta !== null && <span className="analytics-metric-delta">{firstTokenDelta}</span>}
            </>
          )
        },
        {
          label: `${rangeLabel}总耗时 P50 / P95`,
          value: durationPair(
            data.summary.duration_p50_ms,
            data.summary.duration_p95_ms
          ),
          meta: (
            <>
              <span>{`样本 ${data.summary.duration_samples} · 平均 ${formatDurationMs(roundMetric(data.summary.average_duration_ms))}`}</span>
              {durationDelta !== null && <span className="analytics-metric-delta">{durationDelta}</span>}
            </>
          )
        },
        {
          label: `${rangeLabel}首响应后 P50 / P95`,
          value: durationPair(
            data.summary.post_first_token_p50_ms,
            data.summary.post_first_token_p95_ms
          ),
          meta: (
            <>
              <span>{`样本 ${data.summary.post_first_token_samples} · 平均 ${formatDurationMs(roundMetric(data.summary.average_post_first_token_ms))} · 总耗时 − 首响应`}</span>
              {postFirstTokenDelta !== null && <span className="analytics-metric-delta">{postFirstTokenDelta}</span>}
            </>
          )
        },
        {
          label: "近 5 分钟生成速度 P50 / P95",
          value: speedPair(
            fiveMinutes?.generation_p50_tps ?? null,
            fiveMinutes?.generation_p95_tps ?? null
          ),
          meta: `样本 ${fiveMinutes?.generation_samples ?? 0} · 平均 ${formatGenerationSpeed(fiveMinutes?.average_generation_tps ?? null)} · 首个输出至终态`
        },
        {
          label: `${rangeLabel}生成速度 P50 / P95`,
          value: speedPair(
            data.summary.generation_p50_tps,
            data.summary.generation_p95_tps
          ),
          meta: (
            <>
              <span>{`样本 ${data.summary.generation_samples} · 平均 ${formatGenerationSpeed(data.summary.average_generation_tps)} · 首个输出至终态`}</span>
              {generationDelta !== null && <span className="analytics-metric-delta">{generationDelta}</span>}
            </>
          )
        }
      ]} />
    </section>
  ) : null;
  return (
    <>
      <div className="page-header analytics-page-header">
        <div>
          <p className="eyebrow">仪表盘</p>
          <h2>流量与响应概况</h2>
        </div>
        <div className="analytics-header-actions">
          <div className="analytics-segmented" role="group" aria-label="历史统计范围">
            {PRESETS.map((item) => {
              const active = !customRange && preset === item.value;
              return (
                <button
                  type="button"
                  className={active ? "is-active" : ""}
                  aria-pressed={active}
                  onClick={() => {
                    setRangeError(null);
                    onPreferencesChange({ ...current, preset: item.value, customRange: null });
                  }}
                  key={item.value}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          <DateRangePicker
            from={customRange?.from ?? defaultDates.from}
            to={customRange?.to ?? defaultDates.to}
            triggerLabel={customRange ? undefined : "自定义日期"}
            active={Boolean(customRange)}
            onApply={applyCustomRange}
          />
          <button
            type="button"
            className="btn btn-sm analytics-trend-export"
            disabled={!stats.data || trend.length === 0}
            onClick={() => downloadTrendCsv(trend)}
          >
            导出趋势 CSV
          </button>
          <button type="button" className="btn btn-sm analytics-refresh" disabled={stats.loading} onClick={stats.refresh}>{stats.loading ? "刷新中..." : "刷新"}</button>
          <CopyActionButton
            className="analytics-copy-link"
            ariaLabel="复制当前分析视图链接"
            idleText="复制视图链接"
            copiedText="已复制"
            copiedStatus="已复制视图链接"
            getText={() => window.location.href}
          />
        </div>
      </div>
      <div className="analytics-filter-bar">
        <div className="analytics-filter-field">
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
        {/* Hint and action wrap as one group so a narrow row keeps them together. */}
        <div className="analytics-filter-actions">
          {scopeHint && (
            <p className="analytics-filter-hint" role="status">
              {scopeHint}
            </p>
          )}
          <button type="button" className="btn btn-sm analytics-filter-scope" disabled={!stats.data}
            onClick={() => stats.data && onOpenLogs(stats.data.range)}>查看该统计范围日志</button>
        </div>
      </div>
      {rangeError && <div className="error-banner" role="alert">{rangeError}</div>}

      <AnalyticsLoadState loading={stats.loading && !stats.data} error={stats.error} />
      <AnalyticsRefreshStatus loading={stats.loading} error={stats.error} generatedAt={stats.data?.generated_at ?? null} />

      {stats.data && (
        <div className="analytics-data-shell">
          <div
            className="analytics-data-view"
            aria-busy={stats.loading}
          >
            <div className="analytics-overview-metrics">
              <section className="analytics-history-metrics" aria-label="历史范围统计">
                <h3 className="analytics-metric-group-label">历史范围 · {rangeLabel}{statsRoute ? ` · ${routeLabel(statsRoute)} 通道` : ""}{statsStatus ? ` · 状态：${statsStatus === "error" ? "错误" : "正常"}` : ""}{statsModel !== undefined ? ` · 响应模型：${statsModel ?? "未识别模型"}` : ""}</h3>
                <AnalyticsMetricGrid items={[
                  {
                    label: `${rangeLabel}请求`,
                    value: formatCompactMetricNumber(stats.data.summary.requests),
                    exactValue: formatMetricNumber(stats.data.summary.requests),
                    meta: (
                      <>
                        <span>{`${dayLabel} ${formatCompactMetricNumber(stats.data.overview?.today.summary.requests ?? 0)} · 保留累计 ${formatCompactMetricNumber(stats.data.overview?.retained.summary.requests ?? 0)}`}</span>
                        {requestsDelta !== null && <span className="analytics-metric-delta">{requestsDelta}</span>}
                      </>
                    ),
                    tone: "is-request"
                  },
                  {
                    label: `${rangeLabel}错误`,
                    value: formatCompactMetricNumber(stats.data.summary.error_requests),
                    exactValue: formatMetricNumber(stats.data.summary.error_requests),
                    meta: (
                      <>
                        <span>{stats.data.summary.requests > 0
                          ? `占请求 ${((stats.data.summary.error_requests / stats.data.summary.requests) * 100).toFixed(1)}%`
                          : "所选范围暂无请求"}</span>
                        {errorsDelta !== null && <span className="analytics-metric-delta">{errorsDelta}</span>}
                      </>
                    ),
                    tone: stats.data.summary.error_requests > 0 ? "is-error" : undefined
                  },
                  {
                    label: `${rangeLabel} Token`,
                    value: formatCompactMetricNumber(stats.data.summary.total_tokens),
                    exactValue: formatMetricNumber(stats.data.summary.total_tokens),
                    meta: (
                      <>
                        <span>{`${dayLabel} ${formatCompactMetricNumber(stats.data.overview?.today.summary.total_tokens ?? 0)} · 保留累计 ${formatCompactMetricNumber(stats.data.overview?.retained.summary.total_tokens ?? 0)}`}</span>
                        {tokensDelta !== null && <span className="analytics-metric-delta">{tokensDelta}</span>}
                      </>
                    ),
                    tone: "is-token"
                  }
                ]} />
              </section>
              <section className="analytics-recent-metrics" aria-label="近五分钟运行指标">
                <h3 className="analytics-metric-group-label">近 5 分钟 · 采样快照{statsRoute ? ` · ${routeLabel(statsRoute)} 通道` : ""}</h3>
                <AnalyticsMetricGrid items={[
                  {
                    label: "近 5 分钟缓存命中",
                    value: cacheHitRate(
                      fiveMinutes?.input_tokens ?? 0,
                      fiveMinutes?.cache_read_tokens ?? 0
                    ),
                    meta: `${formatCompactMetricNumber(fiveMinutes?.cache_read_tokens ?? 0)} 读取`,
                    tone: "is-cache"
                  },
                  {
                    label: "近 5 分钟 RPM",
                    value: `${(fiveMinutes?.average_rpm ?? 0).toFixed(2)} RPM`,
                    meta: (
                      <>
                        <span>
                          近 5 分钟 {formatCompactMetricNumber(Math.round(
                            fiveMinutes?.average_tpm ?? 0
                          ))} TPM
                        </span>
                        <span>
                          近 1 分钟 {(oneMinute?.requests ?? 0).toFixed(2)} RPM
                          {" · "}
                          {formatCompactMetricNumber(oneMinute?.total_tokens ?? 0)} TPM
                        </span>
                      </>
                    )
                  }
                ]} />
              </section>
            </div>

            {stats.data.summary.requests === 0 ? (
              <>
                <AnalyticsEmptyState hasRetainedLogs={stats.data.retained_range.oldest_at !== null} onNavigate={onNavigate} />
                {latencyMetrics}
              </>
            ) : <div className="analytics-detail-grid">
            <div className="analytics-chart-grid">
              <AnalyticsPanel title="请求趋势" meta={granularity === "hour" ? "按小时" : "按天"}>
                <AnalyticsTrendChart points={trend} metric="requests" onOpenPeriodLogs={openTrendPeriod} />
              </AnalyticsPanel>
              <AnalyticsPanel title="Token 趋势" meta={granularity === "hour" ? "按小时" : "按天"}>
                <AnalyticsTrendChart points={trend} metric="total_tokens" onOpenPeriodLogs={openTrendPeriod} />
              </AnalyticsPanel>
            </div>

            <div className="analytics-breakdown-grid">
              <AnalyticsPanel
                title="来源分布"
                meta={sourceDimension === "host" ? "请求量 Top 12 · 占当前范围" : "占当前范围"}
                actions={(
                  <div className="analytics-panel-controls">
                    <AnalyticsSegmented
                      label="来源维度"
                      value={sourceDimension}
                      options={SOURCE_OPTIONS}
                      onChange={(sourceDimension) => onPreferencesChange({ ...current, sourceDimension })}
                    />
                    <AnalyticsSegmented
                      label="来源度量"
                      value={sourceMeasure}
                      options={MEASURE_OPTIONS}
                      onChange={(sourceMeasure) => onPreferencesChange({ ...current, sourceMeasure })}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出来源分布 CSV"
                      onClick={() => downloadDistributionCsv(
                        "source-distribution",
                        sourceDimension === "platform" ? "platform" : "host",
                        sourceDimension === "platform"
                          ? platforms.map((row) => distributionRow(row.label, row))
                          : stats.data!.by_host.map((row) => distributionRow(row.host, row))
                      )}
                    >
                      导出 CSV
                    </button>
                  </div>
                )}
              >
                <AnalyticsDistribution total={stats.data.summary[sourceMeasure]} rows={(sourceDimension === "platform"
                  ? platforms.map((row) => ({
                      ...row,
                      tone: row.label === "Claude" ? "is-claude" : "is-primary"
                    }))
                  : stats.data.by_host.map((row) => ({ label: row.host, ...row })))
                  .map((row) => ({
                    label: row.label,
                    value: row[sourceMeasure],
                    meta: [
                      sourceMeasure === "requests"
                        ? `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`
                        : `${formatCompactMetricNumber(row.requests)} 请求 · ${formatCompactMetricNumber(row.error_requests)} 错误`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    tone: "tone" in row ? row.tone : undefined,
                    onOpenLogs: sourceDimension === "host"
                      ? () => onOpenLogs({ ...stats.data!.range, host: row.label }) : undefined
                  }))} />
              </AnalyticsPanel>
              <AnalyticsPanel
                title="响应模型"
                meta="请求量 Top 12 · 占当前范围"
                actions={(
                  <div className="analytics-panel-controls">
                    <AnalyticsSegmented
                      label="模型分布度量"
                      value={modelMeasure}
                      options={MEASURE_OPTIONS}
                      onChange={(modelMeasure) => onPreferencesChange({ ...current, modelMeasure })}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出模型分布 CSV"
                      onClick={() => downloadDistributionCsv(
                        "model-distribution",
                        "model",
                        stats.data!.by_model.map((row) => distributionRow(row.model ?? "未识别模型", row))
                      )}
                    >
                      导出 CSV
                    </button>
                  </div>
                )}
              >
                <AnalyticsDistribution total={stats.data.summary[modelMeasure]} rows={stats.data.by_model.map((row) => ({
                  label: row.model ?? "未识别模型",
                  value: row[modelMeasure],
                  onOpenLogs: () => onOpenLogs({ ...stats.data!.range, model: row.model }),
                  meta: [
                    modelMeasure === "requests"
                      ? `${formatCompactMetricNumber(row.total_tokens)} Token`
                      : `${formatCompactMetricNumber(row.requests)} 请求`,
                    averageDurationMeta(row.average_duration_ms)
                  ].filter(Boolean).join(" · ")
                }))} />
              </AnalyticsPanel>
            </div>

            <AnalyticsPanel
              title="模型路径"
              className="analytics-model-path-panel"
              meta="请求量 Top 20 · 请求 → 上游 → 响应 · 点击表头排序 · 点击响应模型查看该 Host 日志"
              actions={stats.data.model_mappings.length === 0 ? undefined : (
                <button type="button" className="btn btn-sm" aria-label="导出模型路径 CSV"
                  onClick={() => downloadModelPathCsv(sortedModelMappings)}>导出 CSV</button>
              )}
            >
              {stats.data.model_mappings.length === 0 ? (
                <div className="analytics-inline-empty">暂无模型映射数据</div>
              ) : (
                <div className="analytics-table-scroll">
                  <table className="analytics-table">
                    <thead>
                      <tr>
                        <th scope="col">Host</th>
                        <th scope="col">请求模型</th>
                        <th scope="col">上游模型</th>
                        <th scope="col">响应模型</th>
                        <SortableHeader label="请求" sortKey="requests" sort={modelPathSort} onSort={toggleModelPathSort} />
                        <SortableHeader label="错误" sortKey="error_requests" sort={modelPathSort} onSort={toggleModelPathSort} />
                        <SortableHeader label="缓存命中率" sortKey="cache_hit_rate" sort={modelPathSort} onSort={toggleModelPathSort} />
                        <SortableHeader label="总 Token" sortKey="total_tokens" sort={modelPathSort} onSort={toggleModelPathSort} />
                        <SortableHeader label="平均耗时" sortKey="average_duration_ms" sort={modelPathSort} onSort={toggleModelPathSort} />
                      </tr>
                    </thead>
                    <tbody>
                      {sortedModelMappings.map((row, index) => (
                        <tr key={`${row.host}-${row.source_model}-${row.target_model}-${row.response_model}-${index}`}>
                          <td><code title={row.host}>{row.host}</code></td>
                          <td><code title={row.source_model ?? "-"}>{row.source_model ?? "-"}</code></td>
                          <td><code title={row.target_model ?? "-"}>{row.target_model ?? "-"}</code></td>
                          <td><button type="button" className="analytics-drilldown"
                            aria-label={`查看 ${row.host} 上 ${row.response_model ?? "未识别模型"} 的请求日志`}
                            onClick={() => onOpenLogs({ ...stats.data!.range, host: row.host, model: row.response_model })}>
                            <code title={row.response_model ?? "未识别模型"}>{row.response_model ?? "未识别模型"} ↗</code>
                          </button></td>
                          <td>{formatMetricNumber(row.requests)}</td>
                          <td className={row.error_requests > 0 ? "is-error" : undefined}>
                            {formatMetricNumber(row.error_requests)}
                          </td>
                          <td>{cacheHitRate(row.input_tokens, row.cache_read_tokens)}</td>
                          <td>{formatMetricNumber(row.total_tokens)}</td>
                          <td>{formatDurationMs(roundMetric(row.average_duration_ms))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </AnalyticsPanel>

            {latencyMetrics}

            <AnalyticsPanel
              title="模型耗时"
              className="analytics-model-latency-panel"
              meta="请求量 Top 12 · 平均 / P50 / P95（总耗时 / 首响应 / 首响应后）· 点击表头排序 · 点击模型查看日志"
              actions={stats.data.by_model.length === 0 ? undefined : (
                <button type="button" className="btn btn-sm" aria-label="导出模型耗时 CSV"
                  onClick={() => downloadModelLatencyCsv(sortedModels)}>导出 CSV</button>
              )}
            >
              {stats.data.by_model.length === 0 ? (
                <div className="analytics-inline-empty">暂无模型耗时数据</div>
              ) : (
                <div className="analytics-table-scroll">
                  <table className="analytics-table">
                    <thead>
                      <tr>
                        <th scope="col">响应模型</th>
                        <SortableHeader label="请求" sortKey="requests" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="错误" sortKey="error_requests" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="平均总耗时" sortKey="average_duration_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="平均首响应" sortKey="average_first_token_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="平均首响应后" sortKey="average_post_first_token_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="总耗时 P50" sortKey="duration_p50_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="总耗时 P95" sortKey="duration_p95_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="首响应 P50" sortKey="first_token_p50_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="首响应 P95" sortKey="first_token_p95_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="首响应后 P50" sortKey="post_first_token_p50_ms" sort={modelSort} onSort={toggleModelSort} />
                        <SortableHeader label="首响应后 P95" sortKey="post_first_token_p95_ms" sort={modelSort} onSort={toggleModelSort} />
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
                          <td>{formatDurationMs(roundMetric(row.average_duration_ms))}</td>
                          <td>{formatDurationMs(roundMetric(row.average_first_token_ms))}</td>
                          <td>{formatDurationMs(roundMetric(row.average_post_first_token_ms))}</td>
                          <td title={`总耗时样本 ${row.duration_samples ?? 0}`}>{formatDurationMs(roundMetric(row.duration_p50_ms ?? null))}</td>
                          <td title={`总耗时样本 ${row.duration_samples ?? 0}`}>{formatDurationMs(roundMetric(row.duration_p95_ms ?? null))}</td>
                          <td title={`首响应样本 ${row.first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.first_token_p50_ms ?? null))}</td>
                          <td title={`首响应样本 ${row.first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.first_token_p95_ms ?? null))}</td>
                          <td title={`首响应后样本 ${row.post_first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.post_first_token_p50_ms ?? null))}</td>
                          <td title={`首响应后样本 ${row.post_first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.post_first_token_p95_ms ?? null))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </AnalyticsPanel>

            <AnalyticsPanel
              title="端点耗时"
              className="analytics-endpoint-latency-panel"
              meta="请求量 Top 8 · 平均 / P50 / P95（总耗时 / 首响应 / 首响应后）· 点击表头排序 · 点击端点查看日志"
              actions={stats.data.by_endpoint.length === 0 ? undefined : (
                <button type="button" className="btn btn-sm" aria-label="导出端点耗时 CSV"
                  onClick={() => downloadEndpointLatencyCsv(sortedEndpoints)}>导出 CSV</button>
              )}
            >
              {stats.data.by_endpoint.length === 0 ? (
                <div className="analytics-inline-empty">暂无端点耗时数据</div>
              ) : (
                <div className="analytics-table-scroll">
                  <table className="analytics-table">
                    <thead>
                      <tr>
                        <th scope="col">端点</th>
                        <SortableHeader label="请求" sortKey="requests" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="错误" sortKey="error_requests" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="平均总耗时" sortKey="average_duration_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="平均首响应" sortKey="average_first_token_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="平均首响应后" sortKey="average_post_first_token_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="总耗时 P50" sortKey="duration_p50_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="总耗时 P95" sortKey="duration_p95_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="首响应 P50" sortKey="first_token_p50_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="首响应 P95" sortKey="first_token_p95_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="首响应后 P50" sortKey="post_first_token_p50_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                        <SortableHeader label="首响应后 P95" sortKey="post_first_token_p95_ms" sort={endpointSort} onSort={toggleEndpointSort} />
                      </tr>
                    </thead>
                    <tbody>
                      {sortedEndpoints.map((row, index) => (
                        <tr key={`${row.endpoint}-${index}`}>
                          <td><button type="button" className="analytics-drilldown"
                            aria-label={`查看 ${row.endpoint} 的请求日志`}
                            onClick={() => onOpenLogs({ ...stats.data!.range, endpoint: row.endpoint })}>
                            <code title={row.endpoint}>{row.endpoint} ↗</code>
                          </button></td>
                          <td>{formatMetricNumber(row.requests)}</td>
                          <td className={row.error_requests > 0 ? "is-error" : undefined}>
                            {formatMetricNumber(row.error_requests)}
                          </td>
                          <td>{formatDurationMs(roundMetric(row.average_duration_ms))}</td>
                          <td>{formatDurationMs(roundMetric(row.average_first_token_ms))}</td>
                          <td>{formatDurationMs(roundMetric(row.average_post_first_token_ms))}</td>
                          <td title={`总耗时样本 ${row.duration_samples ?? 0}`}>{formatDurationMs(roundMetric(row.duration_p50_ms ?? null))}</td>
                          <td title={`总耗时样本 ${row.duration_samples ?? 0}`}>{formatDurationMs(roundMetric(row.duration_p95_ms ?? null))}</td>
                          <td title={`首响应样本 ${row.first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.first_token_p50_ms ?? null))}</td>
                          <td title={`首响应样本 ${row.first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.first_token_p95_ms ?? null))}</td>
                          <td title={`首响应后样本 ${row.post_first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.post_first_token_p50_ms ?? null))}</td>
                          <td title={`首响应后样本 ${row.post_first_token_samples ?? 0}`}>{formatDurationMs(roundMetric(row.post_first_token_p95_ms ?? null))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </AnalyticsPanel>
            </div>}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-breakdown-grid analytics-secondary-breakdowns">
                <AnalyticsPanel
                  title="端点分布"
                  meta="请求量 Top 8 · 点击查看该端点日志"
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出端点分布 CSV"
                      onClick={() => downloadDistributionCsv(
                        "endpoint-distribution",
                        "endpoint",
                        stats.data!.by_endpoint.map((row) => distributionRow(row.endpoint, row))
                      )}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsDistribution total={stats.data.summary.requests} rows={stats.data.by_endpoint.map((row) => ({
                    label: row.endpoint,
                    value: row.requests,
                    meta: [
                      `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    onOpenLogs: () => onOpenLogs({ ...stats.data!.range, endpoint: row.endpoint })
                  }))} />
                </AnalyticsPanel>
                <AnalyticsPanel
                  title="状态码分布"
                  meta="请求量 Top 12 · 点击查看该状态码日志"
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出状态码分布 CSV"
                      onClick={() => downloadDistributionCsv(
                        "status-distribution",
                        "status",
                        stats.data!.by_status.map((row) => distributionRow(row.status, row))
                      )}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsDistribution total={stats.data.summary.requests} rows={stats.data.by_status.map((row) => ({
                    label: String(row.status),
                    value: row.requests,
                    meta: [
                      `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    tone: row.status >= 400 || row.error_requests > 0 ? "is-error" : undefined,
                    onOpenLogs: () => onOpenLogs({ ...stats.data!.range, statusCode: row.status })
                  }))} />
                </AnalyticsPanel>
                <AnalyticsPanel
                  title="凭据分布"
                  meta="请求量 Top 12 · 点击查看该凭据日志"
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出凭据分布 CSV"
                      onClick={() => downloadDistributionCsv(
                        "credential-distribution",
                        "credential",
                        stats.data!.by_credential.map((row) => distributionRow(row.credential ?? "", row))
                      )}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsDistribution total={stats.data.summary.requests} rows={stats.data.by_credential.map((row) => ({
                    label: row.credential ?? "未标注凭据",
                    value: row.requests,
                    meta: [
                      `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    onOpenLogs: () => onOpenLogs({ ...stats.data!.range, keyName: row.credential })
                  }))} />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.by_profile.length > 0 && (
              <AnalyticsPanel
                title="档案分布"
                meta="请求量 Top 12 · 含未记录档案 · 点击查看该档案日志"
                actions={(
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label="导出档案分布 CSV"
                    onClick={() => downloadProfileDistributionCsv(stats.data!.by_profile)}
                  >
                    导出 CSV
                  </button>
                )}
              >
                <AnalyticsDistribution
                  total={stats.data.by_profile.reduce((sum, row) => sum + row.requests, 0)}
                  rows={stats.data.by_profile.map((row) => ({
                    label: profileRowLabel(profileOptions, row.profile_id, row.profile_name),
                    value: row.requests,
                    meta: [
                      `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`,
                      cacheHitRateValue(row.input_tokens, row.cache_read_tokens) === null
                        ? null
                        : `缓存 ${cacheHitRate(row.input_tokens, row.cache_read_tokens)}`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    tone: row.error_requests > 0 ? "is-error" : undefined,
                    onOpenLogs: () => onOpenLogs({ ...stats.data!.range, profile_id: row.profile_id })
                  }))}
                />
              </AnalyticsPanel>
            )}

            {stats.data.by_scene.length > 0 && (
              <div className="analytics-chart-grid analytics-scene-grid">
                <AnalyticsPanel
                  title="Claude 场景"
                  meta="Claude 请求按场景分布 · 点击查看该场景日志"
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出 Claude 场景分布 CSV"
                      onClick={() => downloadDistributionCsv(
                        "scene-distribution",
                        "scene",
                        stats.data!.by_scene.map((row) => distributionRow(row.scene, row))
                      )}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsDistribution
                    total={stats.data.by_scene.reduce((sum, row) => sum + row.requests, 0)}
                    rows={stats.data.by_scene.map((row) => ({
                      label: CLAUDE_SCENE_LABELS[row.scene],
                      value: row.requests,
                      meta: [
                        `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`,
                        averageDurationMeta(row.average_duration_ms)
                      ].filter(Boolean).join(" · "),
                      tone: row.error_requests > 0 ? "is-error" : undefined,
                      onOpenLogs: () => onOpenLogs({ ...stats.data!.range, scene: row.scene })
                    }))}
                  />
                </AnalyticsPanel>
                <AnalyticsPanel
                  title="Claude 场景趋势"
                  meta={granularity === "hour" ? "按小时 · 请求数堆叠 · 点击柱段下钻" : "按天 · 请求数堆叠 · 点击柱段下钻"}
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出 Claude 场景趋势 CSV"
                      onClick={() => downloadSceneTrendCsv(sceneTrend)}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsSceneTrendChart
                    buckets={sceneTrend}
                    granularity={granularity}
                    onOpenSceneLogs={(scene) => onOpenLogs({ ...stats.data!.range, scene })}
                    onOpenBucketLogs={(scene, bucket) => onOpenLogs({
                      ...trendBucketRange(bucket, granularity),
                      ...rangeScope,
                      scene
                    })}
                    onOpenPeriodLogs={(bucket) => onOpenLogs({
                      ...trendBucketRange(bucket, granularity),
                      ...rangeScope,
                      // Scene trend only counts Claude rows, so an unfiltered
                      // period drilldown still narrows logs to the Claude route.
                      route: stats.data!.range.route ?? "claude",
                      ...(stats.data!.range.scene ? { scene: stats.data!.range.scene } : {})
                    })}
                  />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-chart-grid">
                <AnalyticsPanel
                  title="响应耗时趋势"
                  meta={granularity === "hour" ? "按小时 · 总耗时 / 首响应 / 首响应后" : "按天 · 总耗时 / 首响应 / 首响应后"}
                  actions={(
                    <AnalyticsSegmented
                      label="耗时趋势统计"
                      value={latencyTrend}
                      options={LATENCY_TREND_OPTIONS}
                      onChange={(latencyTrend) => onPreferencesChange({ ...current, latencyTrend })}
                    />
                  )}
                >
                  <AnalyticsTrendChart points={trend} metric="average_duration_ms" stat={latencyTrend} onOpenPeriodLogs={openTrendPeriod} />
                </AnalyticsPanel>
                <AnalyticsPanel title="耗时分布" meta="按总耗时 · 点击柱体查看该区间日志">
                  <AnalyticsDurationHistogram
                    buckets={stats.data.duration_histogram}
                    summary={stats.data.summary}
                    onOpenBucket={(bucket) => onOpenLogs({
                      ...stats.data!.range,
                      ...(bucket.min_ms > 0 ? { minDurationMs: bucket.min_ms } : {}),
                      ...(bucket.max_ms !== null ? { maxDurationMs: bucket.max_ms } : {})
                    })}
                  />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-chart-grid">
                <AnalyticsPanel title="首响应分布" meta="按首响应耗时 · 点击柱体查看该区间日志">
                  <AnalyticsDurationHistogram
                    buckets={stats.data.first_token_histogram}
                    summary={stats.data.summary}
                    metric="first_token"
                    onOpenBucket={(bucket) => onOpenLogs({
                      ...stats.data!.range,
                      ...(bucket.min_ms > 0 ? { minFirstTokenMs: bucket.min_ms } : {}),
                      ...(bucket.max_ms !== null ? { maxFirstTokenMs: bucket.max_ms } : {})
                    })}
                  />
                </AnalyticsPanel>
                <AnalyticsPanel title="最慢首响应" meta="首响应耗时 Top 5 · 点击在日志中打开">
                  <AnalyticsSlowestRequests rows={stats.data.slowest_first_token_requests} onOpenLog={onOpenLog} metric="first_token" />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-chart-grid">
                <AnalyticsPanel title="首响应后耗时分布" meta="总耗时 − 首响应 · 点击柱体查看该区间日志">
                  <AnalyticsDurationHistogram
                    buckets={stats.data.post_first_token_histogram}
                    summary={stats.data.summary}
                    metric="post_first_token"
                    onOpenBucket={(bucket) => onOpenLogs({
                      ...stats.data!.range,
                      ...(bucket.min_ms > 0 ? { minPostFirstTokenMs: bucket.min_ms } : {}),
                      ...(bucket.max_ms !== null ? { maxPostFirstTokenMs: bucket.max_ms } : {})
                    })}
                  />
                </AnalyticsPanel>
                <AnalyticsPanel title="最慢首响应后耗时" meta="首响应后耗时 Top 5 · 点击在日志中打开">
                  <AnalyticsSlowestRequests rows={stats.data.slowest_post_first_token_requests} onOpenLog={onOpenLog} metric="post_first_token" />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-chart-grid">
                <AnalyticsPanel
                  title="生成速度趋势"
                  meta={granularity === "hour" ? "按小时 · 平均 / P50 / P95（tok/s）" : "按天 · 平均 / P50 / P95（tok/s）"}
                  actions={(
                    <AnalyticsSegmented
                      label="生成速度趋势统计"
                      value={speedTrend}
                      options={LATENCY_TREND_OPTIONS}
                      onChange={(speedTrend) => onPreferencesChange({ ...current, speedTrend })}
                    />
                  )}
                >
                  <AnalyticsTrendChart points={trend} metric="average_generation_tps" stat={speedTrend} onOpenPeriodLogs={openTrendPeriod} />
                </AnalyticsPanel>
                <AnalyticsPanel title="生成速度分布" meta="输出 Token / 秒 · 点击柱体查看该区间日志">
                  <AnalyticsSpeedHistogram
                    buckets={stats.data.generation_tps_histogram}
                    summary={stats.data.summary}
                    onOpenBucket={(bucket) => onOpenLogs({
                      ...stats.data!.range,
                      ...(bucket.min_tps > 0 ? { minGenerationTps: bucket.min_tps } : {}),
                      ...(bucket.max_tps !== null ? { maxGenerationTps: bucket.max_tps } : {})
                    })}
                  />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-chart-grid">
                <AnalyticsPanel title="模型生成速度" meta="请求量 Top 12 · 平均 / P50 / P95（tok/s）· 点击模型查看日志">
                  <AnalyticsModelSpeed
                    rows={stats.data.by_model}
                    onOpenModel={(model) => onOpenLogs({ ...stats.data!.range, model })}
                  />
                </AnalyticsPanel>
                <AnalyticsPanel title="最慢生成" meta="生成速度最低 Top 5 · 点击在日志中打开">
                  <AnalyticsSlowestRequests rows={stats.data.slowest_generation_requests} onOpenLog={onOpenLog} metric="generation" />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-chart-grid">
                <AnalyticsPanel
                  title="结果分布"
                  meta="按结果分类 · 点击查看该结果日志"
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出结果分布 CSV"
                      onClick={() => downloadDistributionCsv(
                        "outcome-distribution",
                        "stream_outcome",
                        stats.data!.by_outcome.map((row) => distributionRow(row.outcome ?? "", row))
                      )}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsDistribution total={stats.data.summary.requests} rows={stats.data.by_outcome.map((row) => ({
                    label: streamOutcomeLabel(row.outcome),
                    value: row.requests,
                    meta: [
                      `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    tone: (row.outcome !== null && row.outcome !== "success") || row.error_requests > 0 ? "is-error" : undefined,
                    onOpenLogs: () => onOpenLogs({ ...stats.data!.range, outcome: row.outcome })
                  }))} />
                </AnalyticsPanel>
                <AnalyticsPanel title="最慢请求" meta="总耗时 Top 5 · 点击在日志中打开">
                  <AnalyticsSlowestRequests rows={stats.data.slowest_requests} onOpenLog={onOpenLog} />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <AnalyticsPanel
                title="搜索回退"
                meta="原生搜索失败后由 MCP 接管 · 点击原因查看日志"
                actions={stats.data.search_recovery.requests > 0 ? (
                  <div className="analytics-panel-controls">
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出搜索回退 CSV"
                      onClick={() => downloadSearchRecoveryCsv(stats.data!.search_recovery)}
                    >
                      导出 CSV
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onOpenLogs({ ...stats.data!.range, searchRecovery: "any" })}
                    >
                      查看全部回退日志
                    </button>
                  </div>
                ) : undefined}
              >
                <AnalyticsSearchRecovery
                  stats={stats.data.search_recovery}
                  onOpenLogs={(searchRecovery) => onOpenLogs({ ...stats.data!.range, searchRecovery })}
                />
              </AnalyticsPanel>
            )}

            {stats.data.summary.requests > 0 && (
              <div className="analytics-chart-grid">
                <AnalyticsPanel
                  title="结果类别"
                  meta="按请求结果类别 · 点击查看该类别日志"
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出结果类别 CSV"
                      onClick={() => downloadDistributionCsv(
                        "result-category-distribution",
                        "result_category",
                        stats.data!.by_result_category.map((row) => distributionRow(row.category ?? "", row))
                      )}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsDistribution total={stats.data.summary.requests} rows={stats.data.by_result_category.map((row) => ({
                    label: requestResultCategoryLabel(row.category),
                    value: row.requests,
                    meta: [
                      `${formatCompactMetricNumber(row.error_requests)} 错误 · ${formatCompactMetricNumber(row.total_tokens)} Token`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    tone: (row.category !== null && row.category !== "success") || row.error_requests > 0 ? "is-error" : undefined,
                    onOpenLogs: () => onOpenLogs({ ...stats.data!.range, resultCategory: row.category })
                  }))} />
                </AnalyticsPanel>
                <AnalyticsPanel
                  title="错误摘要"
                  meta="错误请求 Top 12 · 占错误请求 · 点击按该错误摘要筛选日志"
                  actions={(
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label="导出错误摘要 CSV"
                      onClick={() => downloadDistributionCsv(
                        "error-summary",
                        "error_summary",
                        stats.data!.by_error.map((row) => distributionRow(row.error_summary, row))
                      )}
                    >
                      导出 CSV
                    </button>
                  )}
                >
                  <AnalyticsDistribution total={stats.data.summary.error_requests} rows={stats.data.by_error.map((row) => ({
                    label: row.error_summary,
                    value: row.requests,
                    meta: [
                      `${formatCompactMetricNumber(row.total_tokens)} Token`,
                      averageDurationMeta(row.average_duration_ms)
                    ].filter(Boolean).join(" · "),
                    tone: "is-error",
                    onOpenLogs: () => onOpenLogs({ ...stats.data!.range, errorSummary: row.error_summary })
                  }))} />
                </AnalyticsPanel>
              </div>
            )}

            {stats.data.summary.requests > 0 && (
              <AnalyticsPanel
                title="时段分布"
                meta="按本地小时 · 请求与错误"
                actions={(
                  <button type="button" className="btn btn-sm" aria-label="导出时段分布 CSV"
                    onClick={() => downloadHourProfileCsv(hourProfile)}>导出 CSV</button>
                )}
              >
                <AnalyticsHourProfile buckets={hourProfile} />
              </AnalyticsPanel>
            )}

            <RetainedRange stats={stats.data} />
          </div>
        </div>
      )}
    </>
  );
}

function customRangeLabel(from: string, to: string): string {
  const start = parseInputDate(from);
  const end = parseInputDate(to);
  const day = (date: Date) => `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;
  const sameYear = start.getFullYear() === end.getFullYear();
  const startLabel = sameYear ? day(start) : `${start.getFullYear()}/${day(start)}`;
  const endLabel = sameYear ? day(end) : `${end.getFullYear()}/${day(end)}`;
  return from === to ? startLabel : `${startLabel}–${endLabel}`;
}

/** Short calendar ranges stay readable as hours; longer ones roll up to days. */
function customRangeGranularity(range: AnalyticsRange): AnalyticsGranularity {
  return Date.parse(range.to) - Date.parse(range.from) <= 2 * DAY_MS ? "hour" : "day";
}

function latencyDeltaLabel(
  currentP50: number | null | undefined,
  currentP95: number | null | undefined,
  previousP50: number | null | undefined,
  previousP95: number | null | undefined
): string | null {
  const p50 = currentP50 !== null && currentP50 !== undefined && previousP50 !== null && previousP50 !== undefined
    ? percentChangeLabel(currentP50, previousP50)
    : null;
  const p95 = currentP95 !== null && currentP95 !== undefined && previousP95 !== null && previousP95 !== undefined
    ? percentChangeLabel(currentP95, previousP95)
    : null;
  const parts = [
    p50 === null ? null : `P50 ${p50}`,
    p95 === null ? null : `P95 ${p95}`
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : `较上一周期 ${parts.join(" · ")}`;
}

function modelPathSortValue(row: LogStatsSnapshot["model_mappings"][number], key: ModelPathSortKey): number | null {
  switch (key) {
    case "requests": return row.requests;
    case "error_requests": return row.error_requests;
    case "cache_hit_rate": return cacheHitRateValue(row.input_tokens, row.cache_read_tokens);
    case "total_tokens": return row.total_tokens;
    case "average_duration_ms": return row.average_duration_ms;
  }
}

function modelSortValue(row: LogStatsSnapshot["by_model"][number], key: ModelSortKey): number | null {
  switch (key) {
    case "requests": return row.requests;
    case "error_requests": return row.error_requests;
    case "average_duration_ms": return row.average_duration_ms;
    case "average_first_token_ms": return row.average_first_token_ms;
    case "average_post_first_token_ms": return row.average_post_first_token_ms;
    case "duration_p50_ms": return row.duration_p50_ms ?? null;
    case "duration_p95_ms": return row.duration_p95_ms ?? null;
    case "first_token_p50_ms": return row.first_token_p50_ms ?? null;
    case "first_token_p95_ms": return row.first_token_p95_ms ?? null;
    case "post_first_token_p50_ms": return row.post_first_token_p50_ms ?? null;
    case "post_first_token_p95_ms": return row.post_first_token_p95_ms ?? null;
  }
}

function endpointSortValue(row: LogStatsSnapshot["by_endpoint"][number], key: EndpointSortKey): number | null {
  switch (key) {
    case "requests": return row.requests;
    case "error_requests": return row.error_requests;
    case "average_duration_ms": return row.average_duration_ms;
    case "average_first_token_ms": return row.average_first_token_ms;
    case "average_post_first_token_ms": return row.average_post_first_token_ms;
    case "duration_p50_ms": return row.duration_p50_ms ?? null;
    case "duration_p95_ms": return row.duration_p95_ms ?? null;
    case "first_token_p50_ms": return row.first_token_p50_ms ?? null;
    case "first_token_p95_ms": return row.first_token_p95_ms ?? null;
    case "post_first_token_p50_ms": return row.post_first_token_p50_ms ?? null;
    case "post_first_token_p95_ms": return row.post_first_token_p95_ms ?? null;
  }
}

/**
 * Names the natural-day bucket the overview returned. Says 今日 only while that
 * bucket really is the viewer's current local day.
 */
function overviewDayLabel(from: string | null): string {
  if (!from) {
    return "今日";
  }

  const bucketDay = new Date(from);
  if (Number.isNaN(bucketDay.getTime())) {
    return "今日";
  }

  const now = new Date();
  const sameDay =
    bucketDay.getFullYear() === now.getFullYear() &&
    bucketDay.getMonth() === now.getMonth() &&
    bucketDay.getDate() === now.getDate();
  return sameDay
    ? "今日"
    : `${bucketDay.getMonth() + 1}/${bucketDay.getDate()}`;
}
