/** CSV builders and download triggers for the analytics pages' "导出 CSV" actions. */
import type { LogProfileBucket, LogSearchRecoveryStats, LogStatsMetric, LogStatsSnapshot } from "../../shared/types.js";
import { CLAUDE_SCENES } from "../../shared/claude-scheduling.js";
import { csvDocument, downloadCsv } from "../shared/csv.js";
import {
  cacheHitRate,
  inputDate,
  type AnalyticsTrendPoint,
  type HourlyProfileBucket,
  type SceneTrendBucket
} from "./analytics-data.js";

export function usageCsv(points: AnalyticsTrendPoint[]): string {
  const header = [
    "period",
    "requests",
    "normal_requests",
    "error_requests",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "reasoning_tokens",
    "total_tokens"
  ];
  const rows = points.map((point) => [
    point.key,
    point.requests,
    point.normal_requests,
    point.error_requests,
    point.input_tokens,
    point.output_tokens,
    point.cache_read_tokens,
    point.cache_creation_tokens,
    point.reasoning_tokens,
    point.total_tokens
  ]);
  return `\uFEFF${[header, ...rows].map((row) => row.join(",")).join("\n")}\n`;
}

export function downloadUsageCsv(points: AnalyticsTrendPoint[]): void {
  downloadCsv(`compactgate-usage-${inputDate(new Date())}.csv`, usageCsv(points));
}

/** Dashboard trend buckets as CSV: requests, tokens, latency and speed (mean plus P50/P95). */
export function trendCsv(points: AnalyticsTrendPoint[]): string {
  const header = [
    "period", "requests", "normal_requests", "error_requests",
    "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "reasoning_tokens", "total_tokens",
    "average_duration_ms", "average_first_token_ms", "average_post_first_token_ms", "average_generation_tps",
    "duration_p50_ms", "duration_p95_ms", "first_token_p50_ms", "first_token_p95_ms",
    "post_first_token_p50_ms", "post_first_token_p95_ms", "generation_p50_tps", "generation_p95_tps"
  ];
  return csvDocument(header, points.map((point) => [
    point.key,
    point.requests, point.normal_requests, point.error_requests,
    point.input_tokens, point.output_tokens, point.cache_read_tokens, point.cache_creation_tokens,
    point.reasoning_tokens, point.total_tokens,
    point.average_duration_ms, point.average_first_token_ms, point.average_post_first_token_ms,
    point.average_generation_tps,
    point.duration_p50_ms, point.duration_p95_ms,
    point.first_token_p50_ms, point.first_token_p95_ms,
    point.post_first_token_p50_ms, point.post_first_token_p95_ms,
    point.generation_p50_tps, point.generation_p95_tps
  ]));
}

export function downloadTrendCsv(points: AnalyticsTrendPoint[]): void {
  downloadCsv(`compactgate-dashboard-trend-${inputDate(new Date())}.csv`, trendCsv(points));
}

/** Usage model rows as displayed (already sorted); token composition and the table's cache hit rate. */
export function usageModelCsv(rows: LogStatsSnapshot["by_model"]): string {
  const header = [
    "model", "requests", "error_requests",
    "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens",
    "cache_hit_rate", "total_tokens", "average_duration_ms", "average_generation_tps"
  ];
  return csvDocument(header, rows.map((row) => [
    row.model ?? "未识别模型",
    row.requests,
    row.error_requests,
    row.input_tokens,
    row.output_tokens,
    row.cache_read_tokens,
    row.cache_creation_tokens,
    cacheHitRate(row.input_tokens, row.cache_read_tokens),
    row.total_tokens,
    row.average_duration_ms,
    row.average_generation_tps
  ]));
}

export function downloadUsageModelCsv(rows: LogStatsSnapshot["by_model"]): void {
  downloadCsv(`compactgate-usage-models-${inputDate(new Date())}.csv`, usageModelCsv(rows));
}

/** Usage profile rows as displayed (already sorted); token composition and the table's cache hit rate. */
export function usageProfileCsv(rows: LogProfileBucket[]): string {
  const header = [
    "profile_id", "profile_name", "requests", "error_requests",
    "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens",
    "cache_hit_rate", "total_tokens", "average_duration_ms", "average_generation_tps"
  ];
  return csvDocument(header, rows.map((row) => [
    row.profile_id ?? "",
    row.profile_name ?? "",
    row.requests,
    row.error_requests,
    row.input_tokens,
    row.output_tokens,
    row.cache_read_tokens,
    row.cache_creation_tokens,
    cacheHitRate(row.input_tokens, row.cache_read_tokens),
    row.total_tokens,
    row.average_duration_ms,
    row.average_generation_tps
  ]));
}

export function downloadUsageProfileCsv(rows: LogProfileBucket[]): void {
  downloadCsv(`compactgate-usage-profiles-${inputDate(new Date())}.csv`, usageProfileCsv(rows));
}

/** Model latency rows as displayed (already sorted); raw milliseconds and sample counts. */
export function modelLatencyCsv(rows: LogStatsSnapshot["by_model"]): string {
  const header = [
    "model", "requests", "error_requests",
    "average_duration_ms", "average_first_token_ms", "average_post_first_token_ms",
    "duration_samples", "first_token_samples", "post_first_token_samples",
    "duration_p50_ms", "duration_p95_ms",
    "first_token_p50_ms", "first_token_p95_ms",
    "post_first_token_p50_ms", "post_first_token_p95_ms",
    "average_generation_tps", "generation_samples", "generation_p50_tps", "generation_p95_tps"
  ];
  return csvDocument(header, rows.map((row) => [
    row.model ?? "未识别模型",
    row.requests,
    row.error_requests,
    row.average_duration_ms,
    row.average_first_token_ms,
    row.average_post_first_token_ms,
    row.duration_samples ?? 0,
    row.first_token_samples ?? 0,
    row.post_first_token_samples ?? 0,
    row.duration_p50_ms ?? null,
    row.duration_p95_ms ?? null,
    row.first_token_p50_ms ?? null,
    row.first_token_p95_ms ?? null,
    row.post_first_token_p50_ms ?? null,
    row.post_first_token_p95_ms ?? null,
    row.average_generation_tps,
    row.generation_samples ?? 0,
    row.generation_p50_tps ?? null,
    row.generation_p95_tps ?? null
  ]));
}

/** Endpoint latency rows as displayed (already sorted); raw milliseconds and sample counts. */
export function endpointLatencyCsv(rows: LogStatsSnapshot["by_endpoint"]): string {
  const header = [
    "endpoint", "requests", "error_requests",
    "average_duration_ms", "average_first_token_ms", "average_post_first_token_ms",
    "duration_samples", "first_token_samples", "post_first_token_samples",
    "duration_p50_ms", "duration_p95_ms",
    "first_token_p50_ms", "first_token_p95_ms",
    "post_first_token_p50_ms", "post_first_token_p95_ms"
  ];
  return csvDocument(header, rows.map((row) => [
    row.endpoint,
    row.requests,
    row.error_requests,
    row.average_duration_ms,
    row.average_first_token_ms,
    row.average_post_first_token_ms,
    row.duration_samples ?? 0,
    row.first_token_samples ?? 0,
    row.post_first_token_samples ?? 0,
    row.duration_p50_ms ?? null,
    row.duration_p95_ms ?? null,
    row.first_token_p50_ms ?? null,
    row.first_token_p95_ms ?? null,
    row.post_first_token_p50_ms ?? null,
    row.post_first_token_p95_ms ?? null
  ]));
}

/** Model path rows as displayed (already sorted); cache hit rate uses the table's formatted value. */
export function modelPathCsv(rows: LogStatsSnapshot["model_mappings"]): string {
  const header = [
    "host", "source_model", "target_model", "response_model",
    "requests", "error_requests", "cache_hit_rate", "input_tokens", "cache_read_tokens",
    "total_tokens", "average_duration_ms"
  ];
  return csvDocument(header, rows.map((row) => [
    row.host,
    row.source_model,
    row.target_model,
    row.response_model,
    row.requests,
    row.error_requests,
    cacheHitRate(row.input_tokens, row.cache_read_tokens),
    row.input_tokens,
    row.cache_read_tokens,
    row.total_tokens,
    row.average_duration_ms
  ]));
}

/** Local-hour profile rows (hour 0-23) with the same totals the chart tooltips show. */
export function sceneTrendCsv(buckets: SceneTrendBucket[]): string {
  const header = ["period", "total", "error_requests", ...CLAUDE_SCENES];
  return csvDocument(header, buckets.map((bucket) => {
    const counts = new Map(bucket.series.map((item) => [item.scene, item.requests]));
    const errors = bucket.series.reduce((sum, item) => sum + item.error_requests, 0);
    return [bucket.key, bucket.total, errors, ...CLAUDE_SCENES.map((scene) => counts.get(scene) ?? 0)];
  }));
}

export function hourProfileCsv(buckets: HourlyProfileBucket[]): string {
  const header = ["hour", "requests", "error_requests", "total_tokens"];
  return csvDocument(header, buckets.map((bucket) => [
    bucket.hour,
    bucket.requests,
    bucket.error_requests,
    bucket.total_tokens
  ]));
}

/** One row of a distribution panel: its bucket key plus the totals the panel displays. */
export interface DistributionCsvRow {
  key: string | number;
  requests: number;
  error_requests: number;
  total_tokens: number;
  average_duration_ms: number | null;
}

export function distributionRow(
  key: string | number,
  row: Pick<LogStatsMetric, "requests" | "error_requests" | "total_tokens" | "average_duration_ms">
): DistributionCsvRow {
  return {
    key,
    requests: row.requests,
    error_requests: row.error_requests,
    total_tokens: row.total_tokens,
    average_duration_ms: row.average_duration_ms
  };
}

/** Distribution panels' displayed totals as CSV; `keyHeader` names the bucket column. */
export function distributionCsv(keyHeader: string, rows: DistributionCsvRow[]): string {
  return csvDocument(
    [keyHeader, "requests", "error_requests", "total_tokens", "average_duration_ms"],
    rows.map((row) => [row.key, row.requests, row.error_requests, row.total_tokens, row.average_duration_ms])
  );
}

export function downloadDistributionCsv(
  stem: string,
  keyHeader: string,
  rows: DistributionCsvRow[]
): void {
  downloadCsv(`compactgate-${stem}-${inputDate(new Date())}.csv`, distributionCsv(keyHeader, rows));
}

/** Profile distribution rows keep both the profile id and its latest recorded name. */
export function profileDistributionCsv(rows: LogProfileBucket[]): string {
  return csvDocument(
    ["profile_id", "profile_name", "requests", "error_requests", "total_tokens", "average_duration_ms"],
    rows.map((row) => [
      row.profile_id ?? "",
      row.profile_name ?? "",
      row.requests,
      row.error_requests,
      row.total_tokens,
      row.average_duration_ms
    ])
  );
}

export function downloadProfileDistributionCsv(rows: LogProfileBucket[]): void {
  downloadCsv(`compactgate-profile-distribution-${inputDate(new Date())}.csv`, profileDistributionCsv(rows));
}

/** Search fallback summary, trigger reasons and final providers in one sectioned CSV. */
export function searchRecoveryCsv(stats: LogSearchRecoveryStats): string {
  return csvDocument(
    ["row_type", "key", "requests", "success_requests", "failed_requests", "running_requests", "searches"],
    [
      ["summary", "", stats.requests, stats.success_requests, stats.failed_requests, stats.running_requests, stats.searches],
      ...stats.reasons.map((row) => ["reason", row.reason, row.requests, null, row.failed_requests, null, row.searches]),
      ...stats.providers.map((row) => ["provider", row.provider, row.requests, null, null, null, null])
    ]
  );
}

export function downloadSearchRecoveryCsv(stats: LogSearchRecoveryStats): void {
  downloadCsv(`compactgate-search-recovery-${inputDate(new Date())}.csv`, searchRecoveryCsv(stats));
}

export function downloadModelLatencyCsv(rows: LogStatsSnapshot["by_model"]): void {
  downloadCsv(`compactgate-model-latency-${inputDate(new Date())}.csv`, modelLatencyCsv(rows));
}

export function downloadModelPathCsv(rows: LogStatsSnapshot["model_mappings"]): void {
  downloadCsv(`compactgate-model-path-${inputDate(new Date())}.csv`, modelPathCsv(rows));
}

export function downloadEndpointLatencyCsv(rows: LogStatsSnapshot["by_endpoint"]): void {
  downloadCsv(`compactgate-endpoint-latency-${inputDate(new Date())}.csv`, endpointLatencyCsv(rows));
}

export function downloadSceneTrendCsv(buckets: SceneTrendBucket[]): void {
  downloadCsv(`compactgate-scene-trend-${inputDate(new Date())}.csv`, sceneTrendCsv(buckets));
}

export function downloadHourProfileCsv(buckets: HourlyProfileBucket[]): void {
  downloadCsv(`compactgate-hour-profile-${inputDate(new Date())}.csv`, hourProfileCsv(buckets));
}
