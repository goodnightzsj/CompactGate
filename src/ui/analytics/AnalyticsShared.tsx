import { useEffect, useId, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import type {
  LogDurationBucket,
  LogSearchRecoveryFilter,
  LogSearchRecoveryStats,
  LogSlowestRequest,
  LogSpeedBucket,
  LogStatsSnapshot,
  LogStatsSummary
} from "../../shared/types.js";
import { routeLabel } from "../../shared/route-meta.js";
import { CLAUDE_SCENES, CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import {
  WEB_SEARCH_RECOVERY_PROVIDER_LABELS,
  webSearchRecoveryReasonLabel
} from "../../shared/web-search-recovery.js";
import type { StudioPage } from "../app-types.js";
import {
  clamp,
  formatCompactMetricNumber,
  formatDateTime,
  formatDurationMs,
  formatMetricNumber,
  formatShortDateTime
} from "../shared/format.js";
import { cacheHitRate, durationBucketLabel, formatGenerationSpeed, roundMetric, speedBucketLabel, type AnalyticsRouteFilter, type AnalyticsSceneFilter, type AnalyticsStatusFilter, type AnalyticsTrendPoint, type HourlyProfileBucket, type SortPreference } from "./analytics-data.js";
import type { ModelSortKey } from "./analytics-preferences.js";

/** Route scope choices shared by the dashboard and usage filter bars. */
export const ROUTE_FILTER_OPTIONS: ReadonlyArray<{ value: AnalyticsRouteFilter; label: string }> = [
  { value: "all", label: "全部通道" },
  { value: "primary", label: routeLabel("primary") },
  { value: "compact", label: routeLabel("compact") },
  { value: "claude", label: routeLabel("claude") }
];

/** Claude scene scope choices shared by the dashboard and usage filter bars. */
export const SCENE_FILTER_OPTIONS: ReadonlyArray<{ value: AnalyticsSceneFilter; label: string; meta?: string }> = [
  { value: "all", label: "全部场景" },
  ...CLAUDE_SCENES.map((scene) => ({ value: scene, label: CLAUDE_SCENE_LABELS[scene], meta: scene }))
];

/** Request status scope choices shared by the dashboard and usage filter bars. */
export const STATUS_FILTER_OPTIONS: ReadonlyArray<{ value: AnalyticsStatusFilter; label: string }> = [
  { value: "all", label: "全部状态" },
  { value: "normal", label: "正常" },
  { value: "error", label: "错误" }
];

export interface AnalyticsProfileOption {
  value: string;
  label: string;
  meta?: string;
}

/** Profile scope choices for the analytics filter bars; `""` selects the unrecorded group. */
export function profileFilterSelectOptions(
  profileOptions: readonly AnalyticsProfileOption[] | undefined,
  selected: string | null | undefined
): Array<{ value: string; label: string; meta?: string }> {
  return [
    { value: "all", label: "全部档案" },
    ...(profileOptions ?? []).map((option) => ({ ...option })),
    { value: "", label: "未记录档案" },
    ...(selected && !(profileOptions ?? []).some((option) => option.value === selected)
      ? [{ value: selected, label: selected, meta: "已不在配置" }]
      : [])
  ];
}

/** Resolves the display name for a profile filter value (null = unrecorded). */
export function profileFilterLabel(
  profileOptions: readonly AnalyticsProfileOption[] | undefined,
  profileId: string | null,
  storedName?: string | null
): string {
  if (!profileId) return "未记录档案";
  return profileOptions?.find((option) => option.value === profileId)?.label ?? storedName ?? profileId;
}

/** Panel row label: appends the scope when configured so equal names across scopes stay distinct. */
export function profileRowLabel(
  profileOptions: readonly AnalyticsProfileOption[] | undefined,
  profileId: string | null,
  storedName?: string | null
): string {
  if (!profileId) return "未记录档案";
  const option = profileOptions?.find((candidate) => candidate.value === profileId);
  if (option) return option.meta ? `${option.label} · ${option.meta}` : option.label;
  return storedName ?? profileId;
}

export function AnalyticsMetricGrid({
  items
}: {
  items: Array<{
    label: string;
    value: string;
    meta: ReactNode;
    tone?: string;
    exactValue?: string;
  }>;
}) {
  return (
    <div className="analytics-metric-grid">
      {items.map((item) => (
        <article className={`analytics-metric ${item.tone ?? ""}`} key={item.label}>
          <span>{item.label}</span>
          <strong title={item.exactValue}>{item.value}</strong>
          <small>{item.meta}</small>
        </article>
      ))}
    </div>
  );
}

export function AnalyticsPanel({
  title,
  meta,
  actions,
  className = "",
  children
}: {
  title: string;
  meta?: string;
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`card analytics-panel ${className}`}>
      <div className="card-header">
        <h3>{title}</h3>
        {(meta || actions) && (
          <div className="analytics-panel-header-side">
            {meta && <span className="analytics-panel-meta">{meta}</span>}
            {actions}
          </div>
        )}
      </div>
      <div className="analytics-panel-body" role="region" aria-label={title} tabIndex={0}>
        {children}
      </div>
    </section>
  );
}

export function AnalyticsSegmented<T extends string>({
  label,
  value,
  options,
  onChange
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="analytics-segmented analytics-panel-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          type="button"
          className={value === option.value ? "is-active" : ""}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          key={option.value}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** A sortable table header button shared by the dashboard and usage tables. */
export function SortableHeader<K extends string>({ label, sortKey, sort, onSort }: {
  label: string;
  sortKey: K;
  sort: SortPreference<K>;
  onSort: (key: K) => void;
}) {
  const active = sort.key === sortKey;
  return (
    <th scope="col" aria-sort={active ? sort.direction : undefined}>
      <button type="button" className="analytics-sort-button" onClick={() => onSort(sortKey)}>
        {label}
        <span className="analytics-sort-arrow" aria-hidden="true">
          {active ? (sort.direction === "ascending" ? "↑" : "↓") : "↕"}
        </span>
      </button>
    </th>
  );
}

/** Numeric cells shared by the model latency and endpoint latency tables (after the label cell). */
export interface AnalyticsLatencyRow {
  requests: number;
  error_requests: number;
  average_duration_ms: number | null;
  average_first_token_ms: number | null;
  average_post_first_token_ms: number | null;
  duration_p50_ms?: number | null;
  duration_p95_ms?: number | null;
  first_token_p50_ms?: number | null;
  first_token_p95_ms?: number | null;
  post_first_token_p50_ms?: number | null;
  post_first_token_p95_ms?: number | null;
  duration_samples?: number;
  first_token_samples?: number;
  post_first_token_samples?: number;
}

export function AnalyticsLatencyHeaders({ sort, onSort }: {
  sort: SortPreference<ModelSortKey>;
  onSort: (key: ModelSortKey) => void;
}) {
  return (
    <>
      <SortableHeader label="请求" sortKey="requests" sort={sort} onSort={onSort} />
      <SortableHeader label="错误" sortKey="error_requests" sort={sort} onSort={onSort} />
      <SortableHeader label="平均总耗时" sortKey="average_duration_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="平均首响应" sortKey="average_first_token_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="平均首响应后" sortKey="average_post_first_token_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="总耗时 P50" sortKey="duration_p50_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="总耗时 P95" sortKey="duration_p95_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="首响应 P50" sortKey="first_token_p50_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="首响应 P95" sortKey="first_token_p95_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="首响应后 P50" sortKey="post_first_token_p50_ms" sort={sort} onSort={onSort} />
      <SortableHeader label="首响应后 P95" sortKey="post_first_token_p95_ms" sort={sort} onSort={onSort} />
    </>
  );
}

export function AnalyticsLatencyCells({ row }: { row: AnalyticsLatencyRow }) {
  return (
    <>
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
    </>
  );
}

type TrendMetric = "requests" | "total_tokens" | "average_duration_ms" | "average_generation_tps";
export type TrendDurationStat = "average" | "p50" | "p95";

function trendMetricValue(point: AnalyticsTrendPoint, metric: TrendMetric): number {
  if (metric === "average_duration_ms") return point.average_duration_ms ?? 0;
  if (metric === "average_generation_tps") return point.average_generation_tps ?? 0;
  return point[metric];
}

function trendMetricLabel(point: AnalyticsTrendPoint, metric: TrendMetric): string {
  if (metric === "average_duration_ms") {
    return point.average_duration_ms === null ? "-" : formatDurationMs(Math.round(point.average_duration_ms));
  }
  if (metric === "average_generation_tps") {
    return formatGenerationSpeed(point.average_generation_tps);
  }
  return formatMetricNumber(point[metric]);
}

type DurationSeries = "duration" | "first_token" | "post_first_token";

function durationStatValue(point: AnalyticsTrendPoint, stat: TrendDurationStat, series: DurationSeries): number | null {
  if (stat === "average") {
    return series === "duration" ? point.average_duration_ms
      : series === "first_token" ? point.average_first_token_ms : point.average_post_first_token_ms;
  }
  if (stat === "p50") {
    return series === "duration" ? point.duration_p50_ms
      : series === "first_token" ? point.first_token_p50_ms : point.post_first_token_p50_ms;
  }
  return series === "duration" ? point.duration_p95_ms
    : series === "first_token" ? point.first_token_p95_ms : point.post_first_token_p95_ms;
}

function generationStatValue(point: AnalyticsTrendPoint, stat: TrendDurationStat): number | null {
  return stat === "average" ? point.average_generation_tps
    : stat === "p50" ? point.generation_p50_tps : point.generation_p95_tps;
}

export function AnalyticsTrendChart({
  points,
  metric,
  stat = "average",
  onOpenPeriodLogs
}: {
  points: AnalyticsTrendPoint[];
  metric: TrendMetric;
  /** Which latency statistic the duration trend plots; ignored for other metrics. */
  stat?: TrendDurationStat;
  /** Opens logs filtered to the selected bucket's time range. */
  onOpenPeriodLogs?: (point: AnalyticsTrendPoint) => void;
}) {
  const cursor = useChartCursor(points);
  const { width } = cursor;
  const height = 236;
  const inset = { top: 18, right: 18, bottom: 30, left: 52 };
  const isDuration = metric === "average_duration_ms";
  const isSpeed = metric === "average_generation_tps";
  const durationStat: TrendDurationStat = isDuration ? stat : "average";
  const statLabel = durationStat === "average" ? "平均" : durationStat === "p50" ? "P50" : "P95";
  const speedStat: TrendDurationStat = isSpeed ? stat : "average";
  const speedStatLabel = speedStat === "average" ? "平均" : speedStat === "p50" ? "P50" : "P95";
  const durationValue = (point: AnalyticsTrendPoint, series: DurationSeries) =>
    durationStatValue(point, durationStat, series) ?? 0;
  const speedValue = (point: AnalyticsTrendPoint) => generationStatValue(point, speedStat) ?? 0;
  const hasFirstToken = isDuration && points.some((point) => durationStatValue(point, durationStat, "first_token") !== null);
  const hasPostFirstToken = isDuration && points.some((point) => durationStatValue(point, durationStat, "post_first_token") !== null);
  const primaryValue = (point: AnalyticsTrendPoint) => isDuration ? durationValue(point, "duration") : isSpeed ? speedValue(point) : trendMetricValue(point, metric);
  const values = points.map(primaryValue);
  const errors = metric === "requests" ? points.map((point) => point.error_requests) : [];
  const firstTokenValues = hasFirstToken ? points.map((point) => durationValue(point, "first_token")) : [];
  const postFirstTokenValues = hasPostFirstToken ? points.map((point) => durationValue(point, "post_first_token")) : [];
  const max = Math.max(1, ...values, ...errors, ...firstTokenValues, ...postFirstTokenValues);
  const x = (index: number) => inset.left +
    (points.length <= 1 ? 0 : index / (points.length - 1)) * (width - inset.left - inset.right);
  const y = (value: number) => inset.top +
    (1 - value / max) * (height - inset.top - inset.bottom);
  const primaryLine = points.map((point, index) => `${x(index)},${y(primaryValue(point))}`).join(" ");
  const errorLine = errors.map((value, index) => `${x(index)},${y(value)}`).join(" ");
  const firstTokenLine = hasFirstToken
    ? points.map((point, index) => `${x(index)},${y(durationValue(point, "first_token"))}`).join(" ")
    : "";
  const postFirstTokenLine = hasPostFirstToken
    ? points.map((point, index) => `${x(index)},${y(durationValue(point, "post_first_token"))}`).join(" ")
    : "";
  const describePoint = (point: AnalyticsTrendPoint): string => {
    if (metric === "requests") return `${point.label}：${trendMetricLabel(point, metric)} 请求，错误 ${point.error_requests}`;
    if (isSpeed) {
      const value = generationStatValue(point, speedStat);
      const prefix = speedStat === "average" ? "" : `${speedStatLabel} `;
      return `${point.label}：${value === null ? "-" : `${prefix}${formatGenerationSpeed(value)}`}`;
    }
    if (isDuration) {
      const primary = durationStatValue(point, durationStat, "duration");
      const firstValue = durationStatValue(point, durationStat, "first_token");
      const postValue = durationStatValue(point, durationStat, "post_first_token");
      const prefix = durationStat === "average" ? "" : `${statLabel} `;
      const primaryLabel = primary === null ? "-" : `${prefix}${formatDurationMs(Math.round(primary))}`;
      const first = firstValue === null ? "" : `，首响应 ${prefix}${formatDurationMs(Math.round(firstValue))}`;
      const post = postValue === null ? "" : `，首响应后 ${prefix}${formatDurationMs(Math.round(postValue))}`;
      return `${point.label}：${primaryLabel}${first}${post}`;
    }
    return `${point.label}：${trendMetricLabel(point, metric)} Token`;
  };
  const markers = sampleMarkerIndexes(points, width, cursor.index);
  const tickIndexes = [...new Set(width < 480 ? [0, points.length - 1] : [0, Math.floor((points.length - 1) / 2), points.length - 1])]
    .filter((index) => index >= 0);

  if (points.length === 0 || (isDuration
    ? points.every((point) => durationStatValue(point, durationStat, "duration") === null)
    : isSpeed
      ? points.every((point) => generationStatValue(point, speedStat) === null)
      : values.every((value) => value === 0))) {
    return (
      <div className="analytics-chart-empty">
        <strong>当前区间暂无数据</strong>
        <span>统计仅包含 SQLite 中仍保留的请求记录。</span>
      </div>
    );
  }

  const durationLegend = durationStat === "average"
    ? { total: "平均总耗时", first: "平均首响应", post: "平均首响应后" }
    : { total: `总耗时 ${statLabel}`, first: `首响应 ${statLabel}`, post: `首响应后 ${statLabel}` };
  const durationAria = durationStat === "average"
    ? (hasPostFirstToken ? "平均总耗时、首响应与首响应后趋势" : hasFirstToken ? "平均总耗时与首响应趋势" : "平均总耗时趋势")
    : (hasPostFirstToken ? `总耗时、首响应与首响应后 ${statLabel} 趋势` : hasFirstToken ? `总耗时与首响应 ${statLabel} 趋势` : `总耗时 ${statLabel} 趋势`);

  return (
    <div className="analytics-chart-wrap" ref={cursor.setContainer}>
      <div className="analytics-chart-legend" aria-hidden="true">
        <span className="is-primary">{metric === "requests" ? "请求" : isDuration ? durationLegend.total : isSpeed ? (speedStat === "average" ? "平均生成速度" : `生成速度 ${speedStatLabel}`) : "Token"}</span>
        {metric === "requests" && <span className="is-error">错误</span>}
        {hasFirstToken && <span className="is-secondary">{durationLegend.first}</span>}
        {hasPostFirstToken && <span className="is-tertiary">{durationLegend.post}</span>}
      </div>
      <svg
        className="analytics-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={metric === "requests"
          ? "请求与错误趋势"
          : isDuration
            ? durationAria
            : isSpeed
              ? (speedStat === "average" ? "平均生成速度趋势" : `生成速度 ${speedStatLabel} 趋势`)
              : "Token 使用趋势"}
        onPointerMove={(event) => cursor.pickAt(event, inset)}
        onPointerDown={(event) => cursor.pickAt(event, inset)}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const value = max * ratio;
          const tickY = y(value);
          return (
            <g key={ratio}>
              <line x1={inset.left} x2={width - inset.right} y1={tickY} y2={tickY} />
              <text x={inset.left - 8} y={tickY + 4} textAnchor="end">
                {isDuration ? formatDurationMs(Math.round(value)) : isSpeed ? `${formatCompactMetricNumber(Math.round(value))} tok/s` : formatCompactMetricNumber(Math.round(value))}
              </text>
            </g>
          );
        })}
        <polyline className="analytics-chart-line is-primary" points={primaryLine} />
        {metric === "requests" && (
          <polyline className="analytics-chart-line is-error" points={errorLine} />
        )}
        {hasFirstToken && (
          <polyline className="analytics-chart-line is-secondary" points={firstTokenLine} />
        )}
        {hasPostFirstToken && (
          <polyline className="analytics-chart-line is-tertiary" points={postFirstTokenLine} />
        )}
        <line className="analytics-chart-cursor" x1={x(cursor.index)} x2={x(cursor.index)} y1={inset.top} y2={height - inset.bottom} />
        {markers.map(({ index, point }) => (
          <circle
            className="analytics-chart-point"
            cx={x(index)}
            cy={y(primaryValue(point))}
            r="3"
            key={point.key}
          />
        ))}
        {/* The 3px dot is too small to hit, especially on touch where there is no
            hover at all, so the tooltip lives on a transparent 7px target — the
            same pairing the token chart below already uses. */}
        {markers.map(({ index, point }) => (
          <circle
            className="analytics-chart-hit-target"
            cx={x(index)}
            cy={y(primaryValue(point))}
            r="7"
            key={`${point.key}-hit`}
          >
            <title>{describePoint(point)}</title>
          </circle>
        ))}
        {tickIndexes.map((index) => (
          <text
            x={x(index)}
            y={height - 6}
            textAnchor={index === 0 ? "start" : index === points.length - 1 ? "end" : "middle"}
            key={points[index].key}
          >
            {points[index].label}
          </text>
        ))}
      </svg>
      <ChartReadout
        label={metric === "requests" ? "请求趋势时段" : isDuration ? "耗时趋势时段" : isSpeed ? "生成速度趋势时段" : "Token 趋势时段"}
        points={points}
        index={cursor.index}
        onSelect={cursor.selectIndex}
        description={describePoint(points[cursor.index])}
      />
      {onOpenPeriodLogs && (
        <button
          type="button"
          className="btn btn-sm analytics-trend-open"
          aria-label={`查看 ${points[cursor.index].label} 的请求日志`}
          onClick={() => onOpenPeriodLogs(points[cursor.index])}
        >
          查看该时段日志
        </button>
      )}
    </div>
  );
}

export function AnalyticsHourProfile({ buckets }: { buckets: HourlyProfileBucket[] }) {
  const peak = buckets.reduce((best, bucket) => bucket.requests > best.requests ? bucket : best, buckets[0]);
  const total = buckets.reduce((sum, bucket) => sum + bucket.requests, 0);
  const errors = buckets.reduce((sum, bucket) => sum + bucket.error_requests, 0);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.requests));
  const summary = total === 0
    ? "按本地小时请求分布：暂无请求"
    : `按本地小时请求分布：峰值 ${peak.hour} 时 ${peak.requests} 请求，共 ${total} 请求，${errors} 错误`;
  const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00–${String(hour).padStart(2, "0")}:59`;
  return (
    <div className="analytics-hour-profile">
      <div className="analytics-hour-bars" role="img" aria-label={summary}>
        {buckets.map((bucket) => {
          const height = bucket.requests === 0 ? 0 : Math.max(4, Math.round((bucket.requests / max) * 100));
          const errorShare = bucket.requests === 0
            ? 0
            : Math.min(100, Math.round((bucket.error_requests / bucket.requests) * 100));
          return (
            <span
              key={bucket.hour}
              className={`analytics-hour-column ${bucket.requests > 0 ? "has-requests" : ""}`}
              title={`${hourLabel(bucket.hour)}：${bucket.requests} 请求，${bucket.error_requests} 错误，${formatCompactMetricNumber(bucket.total_tokens)} Token`}
            >
              <span className="analytics-hour-track">
                <span className="analytics-hour-fill" style={{ height: `${height}%` }}>
                  {errorShare > 0 && <span className="analytics-hour-error" style={{ height: `${errorShare}%` }} />}
                </span>
              </span>
              <small aria-hidden="true">{bucket.hour % 3 === 0 ? bucket.hour : ""}</small>
            </span>
          );
        })}
      </div>
      <p className="analytics-hour-note">
        {total === 0
          ? "所选范围暂无请求。"
          : `峰值 ${hourLabel(peak.hour)}（${formatCompactMetricNumber(peak.requests)} 请求）· 错误以砖红色叠在柱底 · 按本地小时`}
      </p>
    </div>
  );
}

export function AnalyticsDurationHistogram({
  buckets,
  summary,
  onOpenBucket,
  metric = "duration"
}: {
  buckets: LogDurationBucket[];
  summary: Pick<LogStatsSummary, "duration_p50_ms" | "duration_p95_ms" | "average_duration_ms"> &
    Partial<Pick<LogStatsSummary,
      "first_token_p50_ms" | "first_token_p95_ms" | "average_first_token_ms" |
      "post_first_token_p50_ms" | "post_first_token_p95_ms" | "average_post_first_token_ms"
    >>;
  /** When provided, bars with requests open the logs filtered to that bucket's range. */
  onOpenBucket?: (bucket: LogDurationBucket) => void;
  /** `first_token` and `post_first_token` read their summary fields and labels. */
  metric?: "duration" | "first_token" | "post_first_token";
}) {
  const firstToken = metric === "first_token";
  const postFirstToken = metric === "post_first_token";
  if (buckets.length === 0) {
    return <div className="analytics-inline-empty">{firstToken ? "暂无首响应分布数据" : postFirstToken ? "暂无首响应后耗时分布数据" : "暂无耗时分布数据"}</div>;
  }
  const samples = buckets.reduce((sum, bucket) => sum + bucket.requests, 0);
  const errors = buckets.reduce((sum, bucket) => sum + bucket.error_requests, 0);
  const peak = buckets.reduce((best, bucket) => bucket.requests > best.requests ? bucket : best, buckets[0]);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.requests));
  const roundDuration = (value: number | null) => value === null ? null : Math.round(value);
  const p50Value = firstToken
    ? summary.first_token_p50_ms ?? null
    : postFirstToken ? summary.post_first_token_p50_ms ?? null : summary.duration_p50_ms;
  const p95Value = firstToken
    ? summary.first_token_p95_ms ?? null
    : postFirstToken ? summary.post_first_token_p95_ms ?? null : summary.duration_p95_ms;
  const averageValue = firstToken
    ? summary.average_first_token_ms ?? null
    : postFirstToken ? summary.average_post_first_token_ms ?? null : summary.average_duration_ms;
  const p50 = formatDurationMs(roundDuration(p50Value));
  const p95 = formatDurationMs(roundDuration(p95Value));
  const average = formatDurationMs(roundDuration(averageValue));
  const subject = firstToken ? "首响应分布" : postFirstToken ? "首响应后耗时分布" : "响应耗时分布";
  const sampleNoun = firstToken ? "首响应样本" : postFirstToken ? "首响应后耗时样本" : "耗时样本";
  const summaryLabel = samples === 0
    ? `${subject}：所选范围暂无带${sampleNoun}的请求`
    : `${subject}：P50 ${p50}，P95 ${p95}，峰值 ${durationBucketLabel(peak)} ${peak.requests} 请求，共 ${samples} 请求，${errors} 错误`;
  return (
    <div className="analytics-hour-profile analytics-duration-histogram">
      <div className="analytics-hour-bars" role="group" aria-label={summaryLabel}>
        {buckets.map((bucket) => {
          const label = durationBucketLabel(bucket);
          const height = bucket.requests === 0 ? 0 : Math.max(4, Math.round((bucket.requests / max) * 100));
          const errorShare = bucket.requests === 0
            ? 0
            : Math.min(100, Math.round((bucket.error_requests / bucket.requests) * 100));
          const title = `${firstToken ? "首响应 " : postFirstToken ? "首响应后耗时 " : ""}${label}：${bucket.requests} 请求，${bucket.error_requests} 错误`;
          const body = (
            <>
              <span className="analytics-hour-track">
                <span className="analytics-hour-fill" style={{ height: `${height}%` }}>
                  {errorShare > 0 && <span className="analytics-hour-error" style={{ height: `${errorShare}%` }} />}
                </span>
              </span>
              <small>{label}</small>
            </>
          );
          if (onOpenBucket && bucket.requests > 0) {
            return (
              <button
                key={label}
                type="button"
                className="analytics-hour-column has-requests"
                title={`${title} · 点击在日志中查看`}
                aria-label={firstToken
                  ? `在日志中查看首响应 ${label} 的请求`
                  : postFirstToken
                    ? `在日志中查看首响应后耗时 ${label} 的请求`
                    : `在日志中查看 ${label} 的请求`}
                onClick={() => onOpenBucket(bucket)}
              >
                {body}
              </button>
            );
          }
          return (
            <span key={label} className={`analytics-hour-column ${bucket.requests > 0 ? "has-requests" : ""}`} title={title}>
              {body}
            </span>
          );
        })}
      </div>
      <p className="analytics-hour-note">
        {samples === 0
          ? `所选范围暂无带${sampleNoun}的请求。`
          : `P50 ${p50} · P95 ${p95} · 平均 ${average} · 错误以砖红色叠在柱底 · ${formatCompactMetricNumber(samples)} 条含${sampleNoun}`}
      </p>
    </div>
  );
}

export function AnalyticsSpeedHistogram({
  buckets,
  summary,
  onOpenBucket
}: {
  buckets: LogSpeedBucket[];
  summary: Pick<LogStatsSummary, "generation_p50_tps" | "generation_p95_tps" | "average_generation_tps">;
  /** When provided, bars with requests open the logs filtered to that bucket's range. */
  onOpenBucket?: (bucket: LogSpeedBucket) => void;
}) {
  if (buckets.length === 0) {
    return <div className="analytics-inline-empty">暂无生成速度分布数据</div>;
  }
  const samples = buckets.reduce((sum, bucket) => sum + bucket.requests, 0);
  const errors = buckets.reduce((sum, bucket) => sum + bucket.error_requests, 0);
  const peak = buckets.reduce((best, bucket) => bucket.requests > best.requests ? bucket : best, buckets[0]);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.requests));
  const p50 = formatGenerationSpeed(summary.generation_p50_tps);
  const p95 = formatGenerationSpeed(summary.generation_p95_tps);
  const average = formatGenerationSpeed(summary.average_generation_tps);
  const summaryLabel = samples === 0
    ? "生成速度分布：所选范围暂无带生成速度样本的请求"
    : `生成速度分布：P50 ${p50}，P95 ${p95}，峰值 ${speedBucketLabel(peak)} tok/s ${peak.requests} 请求，共 ${samples} 请求，${errors} 错误`;
  return (
    <div className="analytics-hour-profile analytics-duration-histogram analytics-speed-histogram">
      <div className="analytics-hour-bars" role="group" aria-label={summaryLabel}>
        {buckets.map((bucket) => {
          const label = speedBucketLabel(bucket);
          const height = bucket.requests === 0 ? 0 : Math.max(4, Math.round((bucket.requests / max) * 100));
          const errorShare = bucket.requests === 0
            ? 0
            : Math.min(100, Math.round((bucket.error_requests / bucket.requests) * 100));
          const title = `生成速度 ${label} tok/s：${bucket.requests} 请求，${bucket.error_requests} 错误`;
          const body = (
            <>
              <span className="analytics-hour-track">
                <span className="analytics-hour-fill" style={{ height: `${height}%` }}>
                  {errorShare > 0 && <span className="analytics-hour-error" style={{ height: `${errorShare}%` }} />}
                </span>
              </span>
              <small>{label}</small>
            </>
          );
          if (onOpenBucket && bucket.requests > 0) {
            return (
              <button
                key={label}
                type="button"
                className="analytics-hour-column has-requests"
                title={`${title} · 点击在日志中查看`}
                aria-label={`在日志中查看生成速度 ${label} tok/s 的请求`}
                onClick={() => onOpenBucket(bucket)}
              >
                {body}
              </button>
            );
          }
          return <span key={label} className={`analytics-hour-column ${bucket.requests > 0 ? "has-requests" : ""}`} title={title}>{body}</span>;
        })}
      </div>
      <p className="analytics-hour-note">
        {samples === 0
          ? "所选范围暂无带生成速度样本的请求。"
          : `P50 ${p50} · P95 ${p95} · 平均 ${average} · 错误以砖红色叠在柱底 · ${formatCompactMetricNumber(samples)} 条含生成速度样本 · 单位 tok/s`}
      </p>
    </div>
  );
}

/**
 * Per-model generation-speed ranking: one bar per model scaled to the fastest
 * model's average, with P50 / P95 and sample counts in the meta line. Models
 * without a valid generation sample are left out rather than ranked as "-".
 */
export function AnalyticsModelSpeed({
  rows,
  onOpenModel
}: {
  rows: Array<Pick<LogStatsSnapshot["by_model"][number],
    "model" | "requests" | "average_generation_tps" | "generation_p50_tps" | "generation_p95_tps" | "generation_samples">>;
  /** When provided, a model opens the logs filtered to that response model. */
  onOpenModel?: (model: string | null) => void;
}) {
  const measured = rows
    .filter((row): row is typeof row & { average_generation_tps: number } => typeof row.average_generation_tps === "number")
    .sort((a, b) => b.average_generation_tps - a.average_generation_tps || b.requests - a.requests);
  if (measured.length === 0) {
    return <div className="analytics-inline-empty">所选范围暂无带生成速度样本的模型</div>;
  }
  const max = Math.max(...measured.map((row) => row.average_generation_tps));
  return (
    <div className="analytics-distribution analytics-model-speed">
      {measured.map((row) => {
        const label = row.model ?? "未识别模型";
        const share = max > 0 ? (row.average_generation_tps / max) * 100 : 0;
        return (
          <div className="analytics-distribution-row" key={row.model ?? "__unknown__"}>
            <div className="analytics-distribution-label">
              {onOpenModel
                ? <button type="button" className="analytics-drilldown" title={label}
                    aria-label={`查看 ${label} 的请求日志`} onClick={() => onOpenModel(row.model)}>{label} ↗</button>
                : <span title={label}>{label}</span>}
              <strong title={formatGenerationSpeed(row.average_generation_tps)}>{formatGenerationSpeed(row.average_generation_tps)}</strong>
            </div>
            <div className="analytics-distribution-track">
              <span style={{ "--analytics-share": `${share}%` } as CSSProperties} />
            </div>
            <small>
              {`P50 ${formatGenerationSpeed(row.generation_p50_tps ?? null)} · P95 ${formatGenerationSpeed(row.generation_p95_tps ?? null)} · 样本 ${formatCompactMetricNumber(row.generation_samples ?? 0)} · 请求 ${formatCompactMetricNumber(row.requests)}`}
            </small>
          </div>
        );
      })}
    </div>
  );
}

export function AnalyticsSearchRecovery({
  stats,
  onOpenLogs
}: {
  stats: LogSearchRecoveryStats;
  /** When provided, a trigger reason opens the logs filtered to that reason. */
  onOpenLogs?: (filter: LogSearchRecoveryFilter) => void;
}) {
  if (stats.requests === 0) {
    return <div className="analytics-inline-empty">所选范围没有搜索回退记录</div>;
  }
  const providers = stats.providers
    .map((row) => `${WEB_SEARCH_RECOVERY_PROVIDER_LABELS[row.provider]} ${formatCompactMetricNumber(row.requests)}`)
    .join(" · ");
  return (
    <div className="analytics-search-recovery">
      <dl className="analytics-search-recovery-summary" aria-label="搜索回退汇总">
        <div><dt>回退请求</dt><dd>{formatCompactMetricNumber(stats.requests)}</dd></div>
        <div><dt>成功</dt><dd>{formatCompactMetricNumber(stats.success_requests)}</dd></div>
        <div><dt>失败</dt><dd className={stats.failed_requests > 0 ? "is-error" : undefined}>{formatCompactMetricNumber(stats.failed_requests)}</dd></div>
        <div><dt>MCP 搜索</dt><dd>{formatCompactMetricNumber(stats.searches)}</dd></div>
        {providers && <div><dt>最终提供方</dt><dd>{providers}</dd></div>}
      </dl>
      <AnalyticsDistribution
        total={stats.requests}
        rows={stats.reasons.map((row) => ({
          label: webSearchRecoveryReasonLabel(row.reason),
          value: row.requests,
          meta: `失败 ${formatCompactMetricNumber(row.failed_requests)} · MCP 搜索 ${formatCompactMetricNumber(row.searches)}`,
          tone: row.failed_requests > 0 ? "is-error" : undefined,
          onOpenLogs: onOpenLogs ? () => onOpenLogs(row.reason) : undefined
        }))}
      />
    </div>
  );
}

export function AnalyticsSlowestRequests({
  rows,
  onOpenLog,
  metric = "duration"
}: {
  rows: Array<LogSlowestRequest & { generation_tps?: number | null }>;
  onOpenLog?: (requestId: string) => void;
  /** `first_token`, `post_first_token` and `generation` rank and display that metric as the primary value. */
  metric?: "duration" | "first_token" | "post_first_token" | "generation";
}) {
  const firstToken = metric === "first_token";
  const postFirstToken = metric === "post_first_token";
  const generation = metric === "generation";
  if (rows.length === 0) {
    return <div className="analytics-inline-empty">{generation ? "所选范围暂无带生成速度样本的请求" : firstToken ? "所选范围暂无带首响应样本的请求" : postFirstToken ? "所选范围暂无带首响应后耗时样本的请求" : "所选范围暂无带耗时样本的请求"}</div>;
  }
  return (
    <ol className="analytics-slowest-list">
      {rows.map((row, index) => (
        <li key={row.request_id}>
          <button
            type="button"
            className="analytics-slowest-item"
            disabled={!onOpenLog}
            aria-label={`在日志中打开请求 ${row.request_id}`}
            onClick={() => onOpenLog?.(row.request_id)}
          >
            <span className="analytics-slowest-rank">{index + 1}</span>
            <strong className="analytics-slowest-duration">{generation
              ? formatGenerationSpeed(row.generation_tps ?? null)
              : formatDurationMs(Math.round(
                firstToken ? row.first_token_ms ?? 0 : postFirstToken ? row.duration_ms - (row.first_token_ms ?? 0) : row.duration_ms
              ))}</strong>
            <span className={`log-status ${row.is_error ? "is-err" : "is-ok"}`}>{row.status}</span>
            <span className={`route-chip ${row.route}`}>{routeLabel(row.route)}</span>
            <code className="analytics-slowest-endpoint" title={row.endpoint}>{row.endpoint}</code>
            <span className="analytics-slowest-meta">
              {[
                row.response_model ?? "未识别模型",
                generation
                  ? [
                    `总耗时 ${formatDurationMs(Math.round(row.duration_ms))}`,
                    row.first_token_ms === null ? null : `首响应 ${formatDurationMs(Math.round(row.first_token_ms))}`
                  ].filter(Boolean).join(" · ")
                  : postFirstToken
                    ? `总耗时 ${formatDurationMs(Math.round(row.duration_ms))} · 首响应 ${formatDurationMs(Math.round(row.first_token_ms ?? 0))}`
                    : firstToken
                      ? `总耗时 ${formatDurationMs(Math.round(row.duration_ms))}`
                      : row.first_token_ms === null ? null : `首响应 ${formatDurationMs(Math.round(row.first_token_ms))}`,
                formatDateTime(row.time)
              ].filter(Boolean).join(" · ")}
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

const TOKEN_SERIES = [
  { metric: "input_tokens", label: "输入", tone: "is-input" },
  { metric: "output_tokens", label: "输出", tone: "is-output" },
  { metric: "cache_read_tokens", label: "缓存读取", tone: "is-cache-read" },
  { metric: "cache_creation_tokens", label: "缓存创建", tone: "is-cache-creation" }
] as const;

export function AnalyticsTokenBreakdownChart({ points, onOpenPeriodLogs }: {
  points: AnalyticsTrendPoint[];
  /** Opens logs filtered to the selected bucket's time range. */
  onOpenPeriodLogs?: (point: AnalyticsTrendPoint) => void;
}) {
  const cursor = useChartCursor(points);
  const [hiddenSeries, setHiddenSeries] = useState<string[]>([]);
  const visibleSeries = TOKEN_SERIES.filter((series) => !hiddenSeries.includes(series.metric));
  const { width } = cursor;
  const height = 252;
  const inset = { top: 28, right: 50, bottom: 30, left: 56 };
  const values = TOKEN_SERIES.flatMap((series) => points.map((point) => point[series.metric]));
  const max = Math.max(1, ...visibleSeries.flatMap((series) => points.map((point) => point[series.metric])));
  const x = (index: number) => inset.left +
    (points.length <= 1 ? 0 : index / (points.length - 1)) * (width - inset.left - inset.right);
  const tokenY = (value: number) => inset.top +
    (1 - value / max) * (height - inset.top - inset.bottom);
  const rate = (point: AnalyticsTrendPoint) => point.input_tokens === 0
    ? 0
    : Math.min(100, (point.cache_read_tokens / point.input_tokens) * 100);
  const rateY = (value: number) => inset.top +
    (1 - value / 100) * (height - inset.top - inset.bottom);
  const tickIndexes = [...new Set(width < 480 ? [0, points.length - 1] : [0, Math.floor((points.length - 1) / 2), points.length - 1])]
    .filter((index) => index >= 0);
  const markers = sampleMarkerIndexes(points, width, cursor.index);

  if (points.length === 0 || values.every((value) => value === 0)) {
    return (
      <div className="analytics-chart-empty">
        <strong>当前区间暂无 Token 数据</strong>
        <span>统计仅包含 SQLite 中仍保留且记录到用量的请求。</span>
      </div>
    );
  }

  return (
    <div className="analytics-chart-wrap" ref={cursor.setContainer}>
      <div className="analytics-chart-legend is-token-breakdown" role="group" aria-label="显示的 Token 系列">
        {TOKEN_SERIES.map((series) => (
          <button type="button" className={series.tone} key={series.metric}
            aria-pressed={!hiddenSeries.includes(series.metric)}
            disabled={visibleSeries.length === 1 && visibleSeries[0].metric === series.metric}
            onClick={() => setHiddenSeries((current) => current.includes(series.metric)
              ? current.filter((metric) => metric !== series.metric) : [...current, series.metric])}>
            {series.label}
          </button>
        ))}
        <span className="is-cache-rate">缓存率</span>
      </div>
      <p className="analytics-chart-hint">点击图例对比系列；左轴为 Token，右轴为缓存率（0–100%）。下方保留全部精确读数。</p>
      <svg
        className="analytics-chart analytics-token-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${visibleSeries.map((series) => series.label).join("、")}与缓存命中率趋势`}
        onPointerMove={(event) => cursor.pickAt(event, inset)}
        onPointerDown={(event) => cursor.pickAt(event, inset)}
      >
        <text x={inset.left} y={12}>Token</text>
        <text className="analytics-chart-rate-axis" x={width - inset.right} y={12} textAnchor="end">缓存率 (%)</text>
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const value = max * ratio;
          const tickY = tokenY(value);
          return (
            <g key={ratio}>
              <line x1={inset.left} x2={width - inset.right} y1={tickY} y2={tickY} />
              <text x={inset.left - 8} y={tickY + 4} textAnchor="end">
                {formatCompactMetricNumber(Math.round(value))}
              </text>
            </g>
          );
        })}
        {[0, 50, 100].map((value) => (
          <text key={value} className="analytics-chart-rate-axis" x={width - inset.right + 8} y={rateY(value) + 4}>{value}%</text>
        ))}
        {visibleSeries.map((series) => (
          <polyline
            className={`analytics-chart-line ${series.tone}`}
            points={points.map((point, index) => `${x(index)},${tokenY(point[series.metric])}`).join(" ")}
            key={series.metric}
          />
        ))}
        <polyline
          className="analytics-chart-line is-cache-rate"
          points={points.map((point, index) => `${x(index)},${rateY(rate(point))}`).join(" ")}
        />
        <line className="analytics-chart-cursor" x1={x(cursor.index)} x2={x(cursor.index)} y1={inset.top} y2={height - inset.bottom} />
        {markers.map(({ index, point }) => (
          <circle
            className="analytics-chart-hit-target"
            cx={x(index)}
            cy={tokenY(point[visibleSeries[0].metric])}
            r="7"
            key={point.key}
          >
            <title>{`${point.label}：输入 ${formatMetricNumber(point.input_tokens)}，输出 ${formatMetricNumber(point.output_tokens)}，缓存读取 ${formatMetricNumber(point.cache_read_tokens)}，缓存创建 ${formatMetricNumber(point.cache_creation_tokens)}，缓存率 ${cacheHitRate(point.input_tokens, point.cache_read_tokens)}`}</title>
          </circle>
        ))}
        {tickIndexes.map((index) => (
          <text
            x={x(index)}
            y={height - 6}
            textAnchor={index === 0 ? "start" : index === points.length - 1 ? "end" : "middle"}
            key={points[index].key}
          >
            {points[index].label}
          </text>
        ))}
      </svg>
      <ChartReadout
        label="Token 明细时段"
        points={points}
        index={cursor.index}
        onSelect={cursor.selectIndex}
        description={`${points[cursor.index].label}：${TOKEN_SERIES.map((series) => `${series.label} ${formatMetricNumber(points[cursor.index][series.metric])}`).join("，")}，缓存率 ${cacheHitRate(points[cursor.index].input_tokens, points[cursor.index].cache_read_tokens)}`}
      />
      {onOpenPeriodLogs && (
        <button
          type="button"
          className="btn btn-sm analytics-trend-open"
          aria-label={`查看 ${points[cursor.index].label} 的请求日志`}
          onClick={() => onOpenPeriodLogs(points[cursor.index])}
        >
          查看该时段日志
        </button>
      )}
    </div>
  );
}

/** Widest gap allowed between drawn markers, in CSS px. */
const MARKER_GAP_PX = 8;

/**
 * Picks which points get a dot. Above one marker per ~8px the dots merge into a
 * solid line anyway, so drawing every point over a 30-day hourly range only
 * costs DOM: each point currently also renders a second 7px hit circle and a
 * `<title>`. The cursor is index-driven (`pickAt` works off the svg's own
 * pointer events, not the circles), so dropping markers cannot break it — but
 * the selected index has to stay drawn or the readout would describe a point
 * with no marker under it.
 */
function sampleMarkerIndexes(
  points: AnalyticsTrendPoint[],
  width: number,
  selectedIndex: number
): Array<{ index: number; point: AnalyticsTrendPoint }> {
  const plotWidth = Math.max(1, width - 70);
  const stride = Math.max(1, Math.ceil(points.length / (plotWidth / MARKER_GAP_PX)));
  if (stride === 1) {
    return points.map((point, index) => ({ index, point }));
  }

  const sampled: Array<{ index: number; point: AnalyticsTrendPoint }> = [];
  for (let index = 0; index < points.length; index += stride) {
    sampled.push({ index, point: points[index] });
  }
  const last = points.length - 1;
  if (last >= 0 && sampled[sampled.length - 1]?.index !== last) {
    sampled.push({ index: last, point: points[last] });
  }
  if (selectedIndex >= 0 && !sampled.some((marker) => marker.index === selectedIndex)) {
    sampled.push({ index: selectedIndex, point: points[selectedIndex] });
    sampled.sort((left, right) => left.index - right.index);
  }
  return sampled;
}

function useChartCursor(points: AnalyticsTrendPoint[]) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selectedIndex = points.findIndex((point) => point.key === selectedKey);
  const index = selectedIndex < 0 ? Math.max(0, points.length - 1) : selectedIndex;

  useEffect(() => {
    if (!container) return;
    // Keep SVG coordinates at CSS-pixel scale so labels stay legible on phones.
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, entry.contentRect.width)));
    observer.observe(container);
    return () => observer.disconnect();
  }, [container]);

  function selectIndex(next: number) {
    setSelectedKey(points[next].key);
  }

  function pickAt(event: PointerEvent<SVGSVGElement>, inset: { left: number; right: number }) {
    const rect = event.currentTarget.getBoundingClientRect();
    const position = (event.clientX - rect.left) / rect.width * width;
    selectIndex(clamp(Math.round((position - inset.left) / (width - inset.left - inset.right) * (points.length - 1)), 0, points.length - 1));
  }

  return { setContainer, width, index, selectIndex, pickAt };
}

export function ChartReadout({ label, points, index, onSelect, description }: {
  label: string;
  points: ReadonlyArray<{ key: string }>;
  index: number;
  onSelect: (index: number) => void;
  description: string;
}) {
  const id = useId();
  return (
    <div className="analytics-chart-readout">
      <input id={id} type="range" min={0} max={points.length - 1} step={1} value={index}
        aria-label={label} aria-valuetext={description} onChange={(event) => onSelect(Number(event.target.value))} />
      <output htmlFor={id}>{description}</output>
    </div>
  );
}

export function AnalyticsDistribution({
  rows,
  total
}: {
  rows: Array<{ label: string; value: number; meta?: string; tone?: string; onOpenLogs?: () => void }>;
  total: number;
}) {
  if (rows.length === 0) {
    return <div className="analytics-inline-empty">暂无分布数据</div>;
  }

  return (
    <div className="analytics-distribution">
      {rows.map((row) => (
        <div className="analytics-distribution-row" key={row.label}>
          <div className="analytics-distribution-label">
            {row.onOpenLogs
              ? <button type="button" className="analytics-drilldown" title={row.label}
                  aria-label={`查看 ${row.label} 的请求日志`} onClick={row.onOpenLogs}>{row.label} ↗</button>
              : <span title={row.label}>{row.label}</span>}
            <strong title={formatMetricNumber(row.value)}>{formatCompactMetricNumber(row.value)}
              <small className="analytics-share-label">{total > 0 ? `${(row.value / total * 100).toFixed(1)}%` : "—"}</small>
            </strong>
          </div>
          <div className="analytics-distribution-track">
            <span
              className={row.tone ?? ""}
              style={{ "--analytics-share": `${total > 0 ? row.value / total * 100 : 0}%` } as CSSProperties}
            />
          </div>
          {row.meta && <small>{row.meta}</small>}
        </div>
      ))}
    </div>
  );
}

export function AnalyticsLoadState({
  loading,
  error
}: {
  loading: boolean;
  error: string | null;
}) {
  if (error) {
    return <div className="error-banner" role="alert">{error}</div>;
  }
  if (!loading) {
    return null;
  }
  return (
    <div className="analytics-loading" role="status" aria-live="polite">
      {/* A <p>, not a <span>: `.analytics-loading span` is the skeleton box. The
          boxes carry no text, so the live region had nothing to announce. */}
      <p className="visually-hidden">正在加载统计数据。</p>
      <span />
      <span />
      <span />
      <span />
    </div>
  );
}

export function AnalyticsRefreshStatus({ loading, error, generatedAt }: {
  loading: boolean;
  error: string | null;
  generatedAt: string | null;
}) {
  const message = loading
    ? generatedAt ? "正在更新，当前显示上次统计" : "正在加载统计"
    : error ? generatedAt ? "更新失败，保留上次统计" : "更新失败"
      : generatedAt ? "统计已更新" : "等待统计";
  return (
    <p className="analytics-refresh-status" role="status" data-state={loading ? "loading" : error ? "error" : "ready"}>
      <span>{message}</span>
      {generatedAt && (
        <span>采样于 <time dateTime={generatedAt} title={generatedAt}>{formatDateTime(generatedAt)}</time> · 每分钟自动刷新</span>
      )}
    </p>
  );
}

export function AnalyticsEmptyState({ hasRetainedLogs, onNavigate }: {
  hasRetainedLogs: boolean;
  onNavigate: (page: StudioPage) => void;
}) {
  return (
    <section className="analytics-empty-state">
      <h3>{hasRetainedLogs ? "当前范围没有请求" : "暂无保留日志"}</h3>
      <p>{hasRetainedLogs
        ? "可调整上方时间范围，或查看日志确认请求时间。统计只包含仍保留的记录。"
        : "确认路由配置并通过代理发送请求后，这里会显示统计；已清理的记录不计入用量。"}</p>
      <button type="button" className="btn btn-sm" onClick={() => onNavigate(hasRetainedLogs ? "logs" : "config")}>
        {hasRetainedLogs ? "查看日志" : "检查路由配置"}
      </button>
    </section>
  );
}

export function RetainedRange({ stats }: { stats: Pick<LogStatsSnapshot, "retained_range"> }) {
  const oldest = stats.retained_range.oldest_at;
  const newest = stats.retained_range.newest_at;
  return (
    <span className="analytics-retained-range">
      {oldest && newest
        ? `SQLite 保留记录 ${formatShortDateTime(oldest)} - ${formatShortDateTime(newest)}`
        : "SQLite 暂无保留记录"}
    </span>
  );
}

export function cacheRate(stats: { summary: Pick<LogStatsSnapshot["summary"], "input_tokens" | "cache_read_tokens"> }): string {
  return cacheHitRate(stats.summary.input_tokens, stats.summary.cache_read_tokens);
}

export { cacheHitRate } from "./analytics-data.js";

export function durationPair(p50: number | null, p95: number | null): string {
  return `${formatDurationMs(p50)} / ${formatDurationMs(p95)}`;
}

export function speedPair(p50: number | null, p95: number | null): string {
  return `${formatGenerationSpeed(p50)} / ${formatGenerationSpeed(p95)}`;
}
