import { type CSSProperties, type ReactNode } from "react";
import type {
  LogSearchRecoveryFilter,
  LogSearchRecoveryStats,
  LogSlowestRequest,
  LogStatsSnapshot
} from "../../shared/types.js";
import { routeLabel } from "../../shared/route-meta.js";
import { CLAUDE_SCENES, CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import {
  WEB_SEARCH_RECOVERY_PROVIDER_LABELS,
  webSearchRecoveryReasonLabel
} from "../../shared/web-search-recovery.js";
import type { StudioPage } from "../app-types.js";
import {
  formatCompactMetricNumber,
  formatDateTime,
  formatDurationMs,
  formatMetricNumber,
  formatShortDateTime
} from "../shared/format.js";
import { cacheHitRate, formatGenerationSpeed, roundMetric, type AnalyticsRouteFilter, type AnalyticsSceneFilter, type AnalyticsStatusFilter, type SortPreference } from "./analytics-data.js";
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
