import type { DatabaseSync } from "node:sqlite";
import { DAY_MS } from "../shared/log-range.js";
import { isStreamOutcome, STREAM_OUTCOMES } from "../shared/stream-outcome.js";
import { isRequestResultCategory, REQUEST_RESULT_CATEGORIES } from "../shared/result-category.js";
import { CLAUDE_SCENES, isClaudeScene } from "../shared/claude-scheduling.js";
import {
  isWebSearchRecoveryOutcome,
  isWebSearchRecoveryReason,
  WEB_SEARCH_RECOVERY_OUTCOMES,
  WEB_SEARCH_RECOVERY_REASONS
} from "../shared/web-search-recovery.js";
import type {
  ClaudeScene,
  LogDurationBucket,
  LogSearchRecoveryStats,
  LogSpeedBucket,
  LogStatsMetric,
  LogStatsSnapshot,
  LogStatsSummary,
  LogTrendPercentiles,
  LogUsageStatsSnapshot,
  LogAnalyticsSnapshot,
  RequestResultCategory,
  RouteKind,
  StreamOutcome,
  WebSearchRecoveryReason
} from "../shared/types.js";
import {
  LOG_STANDALONE_ERROR_SQL,
  LOG_EFFECTIVE_MODEL_SQL,
  LOG_DISPLAY_ENDPOINT_SQL,
  LOG_ERROR_SUMMARY_SQL,
  LOG_GENERATION_TPS_SQL,
  LOG_POST_FIRST_TOKEN_MS_SQL,
  normalizeRoute,
  readNullableNumber
} from "./logger-helpers.js";

export type LogStatsOptions = LogStatsSnapshot["range"] & {
  view?: "usage";
  /** Adds the equally long window immediately before `from` as `previous`. */
  compare?: "previous";
};

/**
 * Route, Claude scene, routing profile, request status and effective response
 * model scoping shared by every stats query: an empty suffix when no scope
 * filter is set, otherwise bound parameters appended after the range
 * placeholders. Keeping it in one helper keeps the filter identical across the
 * aggregate, percentile, trend and slowest statements.
 */
interface StatsScopeFilter {
  sql: string;
  params: Array<RouteKind | ClaudeScene | string>;
}

type StatsScopeInput = Pick<LogStatsOptions, "route" | "scene" | "profile_id" | "status" | "model">;

const NO_SCOPE_FILTER: StatsScopeFilter = { sql: "", params: [] };

function statsScopeFilter(scope: StatsScopeInput): StatsScopeFilter {
  const conditions: string[] = [];
  const params: Array<RouteKind | ClaudeScene | string> = [];
  if (scope.route) {
    conditions.push("route = ?");
    params.push(scope.route);
  }
  if (scope.scene) {
    conditions.push("claude_scene = ?");
    params.push(scope.scene);
  }
  if (scope.profile_id !== undefined) {
    if (scope.profile_id === null) {
      conditions.push("profile_id IS NULL");
    } else {
      conditions.push("profile_id = ?");
      params.push(scope.profile_id);
    }
  }
  if (scope.status) {
    conditions.push(scope.status === "error" ? LOG_STANDALONE_ERROR_SQL : `NOT ${LOG_STANDALONE_ERROR_SQL}`);
  }
  if (scope.model !== undefined) {
    if (scope.model === null) {
      conditions.push(`(${LOG_EFFECTIVE_MODEL_SQL}) IS NULL`);
    } else {
      conditions.push(`(${LOG_EFFECTIVE_MODEL_SQL}) = ?`);
      params.push(scope.model);
    }
  }
  return conditions.length ? { sql: ` AND ${conditions.join(" AND ")}`, params } : NO_SCOPE_FILTER;
}

/** The scope fields as an options object for nested summary/overview reads. */
function scopeOptions(scope: StatsScopeInput): StatsScopeInput {
  return {
    ...(scope.route ? { route: scope.route } : {}),
    ...(scope.scene ? { scene: scope.scene } : {}),
    ...(scope.profile_id !== undefined ? { profile_id: scope.profile_id } : {}),
    ...(scope.status ? { status: scope.status } : {}),
    ...(scope.model !== undefined ? { model: scope.model } : {})
  };
}

const validToken = (column: string) =>
  `(CASE WHEN typeof(${column}) = 'integer' AND ${column} >= 0 THEN ${column} ELSE NULL END)`;

const INPUT = validToken("input_tokens");
const OUTPUT = validToken("output_tokens");
const CACHED_INPUT = validToken("cached_input_tokens");
const CACHED_OUTPUT = validToken("cached_output_tokens");
const CACHE_READ = validToken("cache_read_input_tokens");
const CACHE_CREATION = validToken("cache_creation_input_tokens");
const REASONING = validToken("reasoning_tokens");
const TOTAL = validToken("total_tokens");
const ADDITIVE_INPUT = `(
  additive_cached_input_tokens = 1 OR
  (${CACHED_INPUT} IS NOT NULL AND ${INPUT} IS NOT NULL AND ${CACHED_INPUT} > ${INPUT})
)`;
const CACHE_READ_TOTAL = `CASE
  WHEN ${CACHE_READ} IS NOT NULL THEN ${CACHE_READ}
  WHEN ${CACHED_INPUT} IS NULL THEN NULL
  WHEN NOT ${ADDITIVE_INPUT} THEN ${CACHED_INPUT}
  ELSE MAX(0, ${CACHED_INPUT} - COALESCE(${CACHE_CREATION}, 0))
END`;
const TOTAL_INPUT = `CASE
  WHEN ${INPUT} IS NULL AND ${CACHED_INPUT} IS NULL AND ${CACHE_READ} IS NULL AND ${CACHE_CREATION} IS NULL
    THEN NULL
  WHEN ${ADDITIVE_INPUT}
    THEN COALESCE(${INPUT}, 0) + MAX(
      CASE WHEN ${CACHE_READ} IS NULL OR ${CACHE_CREATION} IS NULL THEN COALESCE(${CACHED_INPUT}, 0) ELSE 0 END,
      COALESCE(${CACHE_READ_TOTAL}, 0) + COALESCE(${CACHE_CREATION}, 0))
  ELSE ${INPUT}
END`;
const USAGE_OBSERVED = `(
  ${INPUT} IS NOT NULL OR ${OUTPUT} IS NOT NULL OR ${CACHED_INPUT} IS NOT NULL OR
  ${CACHED_OUTPUT} IS NOT NULL OR ${CACHE_READ} IS NOT NULL OR ${CACHE_CREATION} IS NOT NULL OR
  ${REASONING} IS NOT NULL OR ${TOTAL} IS NOT NULL
)`;
const TOTAL_TOKEN_FLOOR = `(
  MAX(COALESCE((${TOTAL_INPUT}), 0), COALESCE((${CACHE_READ_TOTAL}), 0) + COALESCE(${CACHE_CREATION}, 0)) +
  MAX(COALESCE(${REASONING}, 0), COALESCE(${CACHED_OUTPUT}, 0), COALESCE(${OUTPUT}, 0) +
    CASE WHEN additive_cached_output_tokens = 1 THEN COALESCE(${CACHED_OUTPUT}, 0) ELSE 0 END)
)`;
const EFFECTIVE_TOTAL = `CASE WHEN ${USAGE_OBSERVED}
  THEN MAX(COALESCE(${TOTAL}, 0), ${TOTAL_TOKEN_FLOOR})
END`;

// The generation rate projection lives in logger-helpers so the log speed
// filter and the stats aggregation share one definition (LOG_GENERATION_TPS_SQL).

// The row projection every stats query shares; `filterSql` appends the route
// scope right after the two range placeholders (see statsScopeFilter).
const analyticsRowsSql = (filterSql: string) => `
    SELECT
      request_id,
      time,
      status,
      route,
      claude_scene,
      profile_id,
      profile_name,
      upstream_host,
      key_name,
      stream_outcome,
      result_category,
      error_summary,
      ${LOG_DISPLAY_ENDPOINT_SQL} AS endpoint,
      source_model,
      target_model,
      ${LOG_EFFECTIVE_MODEL_SQL} AS response_model,
      CASE WHEN ${LOG_STANDALONE_ERROR_SQL} THEN 1 ELSE 0 END AS is_error,
      CASE WHEN typeof(duration_ms) IN ('integer', 'real') AND duration_ms >= 0 THEN duration_ms END AS duration_ms,
      CASE WHEN typeof(first_token_ms) IN ('integer', 'real') AND first_token_ms >= 0 THEN first_token_ms END AS first_token_ms,
      ${LOG_POST_FIRST_TOKEN_MS_SQL} AS post_first_token_ms,
      CASE WHEN ${USAGE_OBSERVED} THEN 1 ELSE 0 END AS usage_observed,
      ${TOTAL_INPUT} AS input_tokens,
      ${OUTPUT} AS output_tokens,
      ${CACHE_READ_TOTAL} AS cache_read_tokens,
      -- Writes are a breakdown in both dialects; only TOTAL_INPUT decides whether they are additive.
      ${CACHE_CREATION} AS cache_creation_tokens,
      ${REASONING} AS reasoning_tokens,
      ${EFFECTIVE_TOTAL} AS total_tokens,
      ${LOG_GENERATION_TPS_SQL} AS generation_tps
    FROM request_logs
    WHERE time >= ? AND time < ?${filterSql}
`;

const METRIC_SQL = `
  COUNT(*) AS requests,
  COALESCE(SUM(CASE WHEN is_error = 0 THEN 1 ELSE 0 END), 0) AS normal_requests,
  COALESCE(SUM(is_error), 0) AS error_requests,
  COALESCE(SUM(usage_observed), 0) AS usage_observed_requests,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
  COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
  COALESCE(SUM(total_tokens), 0) AS total_tokens,
  AVG(duration_ms) AS average_duration_ms,
  AVG(first_token_ms) AS average_first_token_ms,
  AVG(post_first_token_ms) AS average_post_first_token_ms,
  AVG(generation_tps) AS average_generation_tps
`;

// Ascending total-duration buckets; the SQL CASE keys and the response rows
// both come from this list so their boundaries cannot drift apart.
const DURATION_BUCKETS: ReadonlyArray<Pick<LogDurationBucket, "min_ms" | "max_ms">> = [
  { min_ms: 0, max_ms: 100 },
  { min_ms: 100, max_ms: 300 },
  { min_ms: 300, max_ms: 1_000 },
  { min_ms: 1_000, max_ms: 3_000 },
  { min_ms: 3_000, max_ms: 10_000 },
  { min_ms: 10_000, max_ms: 30_000 },
  { min_ms: 30_000, max_ms: null }
];
const DURATION_BUCKET_KEY_SQL = `CASE ${DURATION_BUCKETS.map((bucket, index) =>
  bucket.max_ms === null ? `ELSE '${index}'` : `WHEN duration_ms < ${bucket.max_ms} THEN '${index}'`
).join(" ")} END`;
// First-token latency reuses the total-duration boundaries so both histograms
// share one axis and bucket labels.
const FIRST_TOKEN_BUCKET_KEY_SQL = `CASE ${DURATION_BUCKETS.map((bucket, index) =>
  bucket.max_ms === null ? `ELSE '${index}'` : `WHEN first_token_ms < ${bucket.max_ms} THEN '${index}'`
).join(" ")} END`;
// Post-first-token latency (duration minus first token) shares the same axis too.
const POST_FIRST_TOKEN_BUCKET_KEY_SQL = `CASE ${DURATION_BUCKETS.map((bucket, index) =>
  bucket.max_ms === null ? `ELSE '${index}'` : `WHEN post_first_token_ms < ${bucket.max_ms} THEN '${index}'`
).join(" ")} END`;
// Generation-rate buckets in ascending tokens per second; the SQL CASE keys and
// the response rows both come from this list so their boundaries cannot drift.
const GENERATION_TPS_BUCKETS: ReadonlyArray<Pick<LogSpeedBucket, "min_tps" | "max_tps">> = [
  { min_tps: 0, max_tps: 10 },
  { min_tps: 10, max_tps: 30 },
  { min_tps: 30, max_tps: 60 },
  { min_tps: 60, max_tps: 120 },
  { min_tps: 120, max_tps: 240 },
  { min_tps: 240, max_tps: null }
];
const GENERATION_TPS_BUCKET_KEY_SQL = `CASE ${GENERATION_TPS_BUCKETS.map((bucket, index) =>
  bucket.max_tps === null ? `ELSE '${index}'` : `WHEN generation_tps < ${bucket.max_tps} THEN '${index}'`
).join(" ")} END`;
const SLOWEST_REQUEST_LIMIT = 5;
// Unknown legacy values fold into the unrecorded (null) outcome bucket.
const STREAM_OUTCOME_SQL = STREAM_OUTCOMES.map((outcome) => `'${outcome}'`).join(", ");
const RESULT_CATEGORY_SQL = REQUEST_RESULT_CATEGORIES.map((category) => `'${category}'`).join(", ");
// Only known scenes form buckets; unknown or legacy values stay out of by_scene.
const CLAUDE_SCENE_SQL = CLAUDE_SCENES.map((scene) => `'${scene}'`).join(", ");

export function readLogStats(db: DatabaseSync, options: LogStatsOptions & { view: "usage" }): LogUsageStatsSnapshot;
export function readLogStats(db: DatabaseSync, options: LogStatsOptions & { view?: undefined }): LogStatsSnapshot;
export function readLogStats(db: DatabaseSync, options: LogStatsOptions): LogAnalyticsSnapshot;
export function readLogStats(db: DatabaseSync, options: LogStatsOptions): LogAnalyticsSnapshot {
  db.exec("SAVEPOINT log_stats");
  try {
    const snapshot = readStatsSnapshot(db, options);
    db.exec("RELEASE log_stats");
    return snapshot;
  } catch (error) {
    db.exec("ROLLBACK TO log_stats; RELEASE log_stats");
    throw error;
  }
}

function readStatsSnapshot(db: DatabaseSync, options: LogStatsOptions): LogAnalyticsSnapshot {
  const filter = statsScopeFilter(options);
  const calendar = options.calendar_tz ? calendarGroups(options.from, options.to, options.calendar_tz) : null;
  const generatedAt = new Date().toISOString();
  const retained = db.prepare(
    `SELECT (SELECT MIN(time) FROM request_logs) AS oldest_at,
      (SELECT MAX(time) FROM request_logs) AS newest_at`
  ).get() as Record<string, unknown>;

  // One ephemeral projection per query, not a cache shared across snapshots.
  const statement = db.prepare(`
    WITH analytics_rows AS MATERIALIZED (${analyticsRowsSql(filter.sql)})
    SELECT 'summary' AS dimension, NULL AS key1, NULL AS key2, NULL AS key3, NULL AS key4, ${METRIC_SQL} FROM analytics_rows
    UNION ALL SELECT 'trend', * FROM (
      SELECT substr(time, 1, 13) || ':00:00.000Z' AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY key1 ORDER BY key1
    )
    ${calendar ? `UNION ALL SELECT 'day', * FROM (
      SELECT date(time, ${calendar.offsetSql}) AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY key1
    )` : ""}
    UNION ALL SELECT 'model', * FROM (
      SELECT response_model AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY response_model ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'endpoint', * FROM (
      SELECT endpoint AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY endpoint ORDER BY requests DESC, key1 LIMIT 8
    )
    UNION ALL SELECT 'profile', * FROM (
      SELECT profile_id AS key1, MAX(profile_name) AS key2, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY profile_id ORDER BY requests DESC, key1 LIMIT 12
    )
    ${options.view === "usage" ? "" : `
    UNION ALL SELECT 'status', * FROM (
      SELECT CAST(status AS TEXT) AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY status ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'credential', * FROM (
      SELECT key_name AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY key_name ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'outcome', * FROM (
      SELECT CASE WHEN stream_outcome IN (${STREAM_OUTCOME_SQL}) THEN stream_outcome ELSE NULL END AS key1,
        NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'result_category', * FROM (
      SELECT CASE WHEN result_category IN (${RESULT_CATEGORY_SQL}) THEN result_category ELSE NULL END AS key1,
        NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'scene', * FROM (
      SELECT claude_scene AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows WHERE claude_scene IN (${CLAUDE_SCENE_SQL})
      GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'scene_trend', * FROM (
      SELECT substr(time, 1, 13) || ':00:00.000Z' AS key1, claude_scene AS key2, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows WHERE claude_scene IN (${CLAUDE_SCENE_SQL})
      GROUP BY key1, key2 ORDER BY key1, key2
    )
    UNION ALL SELECT 'error', * FROM (
      SELECT ${LOG_ERROR_SUMMARY_SQL} AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows WHERE ${LOG_ERROR_SUMMARY_SQL} IS NOT NULL
      GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'duration', * FROM (
      SELECT ${DURATION_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows WHERE duration_ms IS NOT NULL GROUP BY key1
    )
    UNION ALL SELECT 'first_token', * FROM (
      SELECT ${FIRST_TOKEN_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows WHERE first_token_ms IS NOT NULL GROUP BY key1
    )
    UNION ALL SELECT 'post_first_token', * FROM (
      SELECT ${POST_FIRST_TOKEN_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows WHERE post_first_token_ms IS NOT NULL GROUP BY key1
    )
    UNION ALL SELECT 'generation_tps', * FROM (
      SELECT ${GENERATION_TPS_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows WHERE generation_tps IS NOT NULL GROUP BY key1
    )
    UNION ALL SELECT 'route', * FROM (
      SELECT route AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY route ORDER BY requests DESC, key1
    )
    UNION ALL SELECT 'host', * FROM (
      SELECT upstream_host AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY upstream_host ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'mapping', * FROM (
      SELECT upstream_host AS key1, source_model AS key2, target_model AS key3, response_model AS key4, ${METRIC_SQL}
      FROM analytics_rows GROUP BY upstream_host, source_model, target_model, response_model
      ORDER BY requests DESC, key1, key2, key3, key4 LIMIT 20
    )`}
  `);
  statement.setReadBigInts(true);
  const rows = statement.all(options.from, options.to, ...filter.params, ...(calendar ? calendar.params : [])) as Array<Record<string, unknown>>;
  const trend = rows.filter(row => row.dimension === "trend");
  const routes = rows.filter(row => row.dimension === "route");
  const hosts = rows.filter(row => row.dimension === "host");
  const models = rows.filter(row => row.dimension === "model");
  const endpoints = rows.filter(row => row.dimension === "endpoint");
  const statuses = rows.filter(row => row.dimension === "status");
  const credentials = rows.filter(row => row.dimension === "credential");
  const outcomes = rows.filter(row => row.dimension === "outcome");
  const resultCategories = rows.filter(row => row.dimension === "result_category");
  const scenes = rows.filter(row => row.dimension === "scene");
  const profiles = rows.filter(row => row.dimension === "profile");
  const sceneTrend = rows.filter(row => row.dimension === "scene_trend");
  const errors = rows.filter(row => row.dimension === "error");
  const durations = rows.filter(row => row.dimension === "duration");
  const firstTokens = rows.filter(row => row.dimension === "first_token");
  const postFirstTokens = rows.filter(row => row.dimension === "post_first_token");
  const generationTpsBuckets = rows.filter(row => row.dimension === "generation_tps");
  const mappings = rows.filter(row => row.dimension === "mapping");
  const summaryMetric = readMetric(rows.find(row => row.dimension === "summary")!);
  const dailyRows = new Map(rows.filter(row => row.dimension === "day").map(row => [row.key1, row]));
  const trendPercentileRows = readTrendPercentiles(db, options, calendar);
  const trendPercentiles = (key: string, bucket: "hourly" | "daily"): LogTrendPercentiles => {
    const metrics = trendPercentileRows[bucket].get(key);
    return {
      duration_p50_ms: metrics?.duration_ms?.p50 ?? null,
      duration_p95_ms: metrics?.duration_ms?.p95 ?? null,
      first_token_p50_ms: metrics?.first_token_ms?.p50 ?? null,
      first_token_p95_ms: metrics?.first_token_ms?.p95 ?? null,
      post_first_token_p50_ms: metrics?.post_first_token_ms?.p50 ?? null,
      post_first_token_p95_ms: metrics?.post_first_token_ms?.p95 ?? null,
      generation_p50_tps: metrics?.generation_tps?.p50 ?? null,
      generation_p95_tps: metrics?.generation_tps?.p95 ?? null
    };
  };

  // The model picker keeps every model in the current scope so switching
  // models never requires clearing the filter first; only the model filter
  // itself is dropped from this lightweight aggregate.
  const modelOptionFilter = statsScopeFilter({
    route: options.route,
    scene: options.scene,
    profile_id: options.profile_id,
    status: options.status
  });
  const modelOptionRows = db.prepare(`
    SELECT (${LOG_EFFECTIVE_MODEL_SQL}) AS model, COUNT(*) AS requests
    FROM request_logs
    WHERE time >= ? AND time < ?${modelOptionFilter.sql}
    GROUP BY 1
    ORDER BY requests DESC, model IS NULL, model ASC
  `).all(options.from, options.to, ...modelOptionFilter.params) as Array<Record<string, unknown>>;

  const common = {
    generated_at: generatedAt,
    range: {
      from: options.from,
      to: options.to,
      ...(options.calendar_tz ? { calendar_tz: options.calendar_tz } : {}),
      ...(options.route ? { route: options.route } : {}),
      ...(options.scene ? { scene: options.scene } : {}),
      ...(options.profile_id !== undefined ? { profile_id: options.profile_id } : {}),
      ...(options.status ? { status: options.status } : {}),
      ...(options.model !== undefined ? { model: options.model } : {})
    },
    retained_range: {
      oldest_at: readString(retained.oldest_at),
      newest_at: readString(retained.newest_at)
    },
    trend: trend.map((row) => ({
      bucket_start: String(row.key1),
      ...readMetric(row),
      ...trendPercentiles(String(row.key1), "hourly")
    })),
    ...(calendar ? {
      daily_trend: calendar.dates.map(date => ({
        date,
        ...readMetric(dailyRows.get(date) ?? {}),
        ...trendPercentiles(date, "daily")
      }))
    } : {}),
    by_model: models.map((row) => ({
      model: readString(row.key1),
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      usage_observed_requests: readNumber(row.usage_observed_requests),
      input_tokens: readNumber(row.input_tokens),
      output_tokens: readNumber(row.output_tokens),
      cache_read_tokens: readNumber(row.cache_read_tokens),
      cache_creation_tokens: readNumber(row.cache_creation_tokens),
      reasoning_tokens: readNumber(row.reasoning_tokens),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms),
      average_first_token_ms: readFiniteNumber(row.average_first_token_ms),
      average_post_first_token_ms: readFiniteNumber(row.average_post_first_token_ms),
      average_generation_tps: readFiniteNumber(row.average_generation_tps)
    })),
    model_options: modelOptionRows.map((row) => ({
      model: readString(row.model),
      requests: readNumber(row.requests)
    })),
    by_endpoint: endpoints.map(endpointBase),
    by_profile: profiles.map((row) => ({
      profile_id: readString(row.key1),
      profile_name: readString(row.key2),
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      usage_observed_requests: readNumber(row.usage_observed_requests),
      input_tokens: readNumber(row.input_tokens),
      output_tokens: readNumber(row.output_tokens),
      cache_read_tokens: readNumber(row.cache_read_tokens),
      cache_creation_tokens: readNumber(row.cache_creation_tokens),
      reasoning_tokens: readNumber(row.reasoning_tokens),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms),
      average_generation_tps: readFiniteNumber(row.average_generation_tps)
    }))
  };
  if (options.view === "usage") {
    return {
      ...common,
      view: "usage",
      summary: readUsageSummary(db, options, summaryMetric),
      ...(options.compare === "previous" ? { previous: readPreviousUsagePeriod(db, options) } : {}),
      overview: null
    };
  }
  const { byModel: modelPercentiles, byEndpoint: endpointPercentiles } = readDimensionPercentiles(db, options);
  const slowest = readSlowestLists(db, options);
  return {
    ...common,
    by_model: common.by_model.map((row) => {
      const percentiles = modelPercentiles.get(row.model);
      const duration = percentiles?.duration_ms;
      const firstToken = percentiles?.first_token_ms;
      const postFirstToken = percentiles?.post_first_token_ms;
      const generation = percentiles?.generation_tps;
      return {
        ...row,
        duration_p50_ms: duration?.p50 ?? null,
        duration_p95_ms: duration?.p95 ?? null,
        first_token_p50_ms: firstToken?.p50 ?? null,
        first_token_p95_ms: firstToken?.p95 ?? null,
        post_first_token_p50_ms: postFirstToken?.p50 ?? null,
        post_first_token_p95_ms: postFirstToken?.p95 ?? null,
        generation_p50_tps: generation?.p50 ?? null,
        generation_p95_tps: generation?.p95 ?? null,
        duration_samples: duration?.samples ?? 0,
        first_token_samples: firstToken?.samples ?? 0,
        post_first_token_samples: postFirstToken?.samples ?? 0,
        generation_samples: generation?.samples ?? 0
      };
    }),
    by_endpoint: endpoints.map((row) => {
      const percentiles = endpointPercentiles.get(readString(row.key1));
      const duration = percentiles?.duration_ms;
      const firstToken = percentiles?.first_token_ms;
      const postFirstToken = percentiles?.post_first_token_ms;
      return {
        ...endpointBase(row),
        duration_p50_ms: duration?.p50 ?? null,
        duration_p95_ms: duration?.p95 ?? null,
        first_token_p50_ms: firstToken?.p50 ?? null,
        first_token_p95_ms: firstToken?.p95 ?? null,
        post_first_token_p50_ms: postFirstToken?.p50 ?? null,
        post_first_token_p95_ms: postFirstToken?.p95 ?? null,
        duration_samples: duration?.samples ?? 0,
        first_token_samples: firstToken?.samples ?? 0,
        post_first_token_samples: postFirstToken?.samples ?? 0
      };
    }),
    range: options,
    summary: readSummary(db, options, summaryMetric),
    ...(options.compare === "previous" ? { previous: readPreviousPeriod(db, options) } : {}),
    by_route: routes.map((row) => ({
      route: normalizeRoute(row.key1),
      ...readMetric(row)
    })),
    by_host: hosts.map((row) => ({
      host: readString(row.key1) ?? "未知 Host",
      ...readMetric(row)
    })),
    by_status: statuses.map((row) => ({
      status: Number(row.key1),
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms)
    })),
    by_credential: credentials.map((row) => ({
      credential: readString(row.key1),
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms)
    })),
    by_outcome: outcomes.map((row) => ({
      outcome: readOutcome(row.key1),
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms)
    })),
    by_result_category: resultCategories.map((row) => ({
      category: readResultCategory(row.key1),
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms)
    })),
    by_scene: scenes.flatMap((row) => isClaudeScene(row.key1) ? [{
      scene: row.key1,
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms)
    }] : []),
    scene_trend: sceneTrend.flatMap((row) => isClaudeScene(row.key2) ? [{
      bucket_start: String(row.key1),
      scene: row.key2,
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests)
    }] : []),
    by_error: errors.map((row) => ({
      error_summary: readString(row.key1) ?? "",
      requests: readNumber(row.requests),
      error_requests: readNumber(row.error_requests),
      total_tokens: readNumber(row.total_tokens),
      average_duration_ms: readFiniteNumber(row.average_duration_ms)
    })),
    search_recovery: readSearchRecoveryStats(db, options, filter),
    duration_histogram: readHistogram(durations),
    first_token_histogram: readHistogram(firstTokens),
    post_first_token_histogram: readHistogram(postFirstTokens),
    generation_tps_histogram: readSpeedHistogram(generationTpsBuckets),
    slowest_requests: slowest.duration,
    slowest_first_token_requests: slowest.first_token,
    slowest_post_first_token_requests: slowest.post_first_token,
    slowest_generation_requests: slowest.generation,
    model_mappings: mappings.map((row) => ({
      host: readString(row.key1) ?? "未知 Host",
      source_model: readString(row.key2),
      target_model: readString(row.key3),
      response_model: readString(row.key4),
      ...readMetric(row)
    })),
    overview: options.includeOverview ? readOverview(db, options.to, generatedAt, options.calendar_tz, options) : null
  };
}

function calendarOffsets(start: number, end: number, timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
  const offsetAt = (time: number) => {
    const name = format.formatToParts(time).find(part => part.type === "timeZoneName")!.value;
    const offset = name.slice(3); // ICU: GMT, GMT±HH:MM or historical GMT±HH:MM:SS.
    if (!offset) return 0;
    const [hours, minutes, seconds = 0] = offset.slice(1).split(":").map(Number);
    return (offset[0] === "-" ? -1 : 1) * (hours * 3600 + minutes * 60 + seconds);
  };
  const segments = [{ start, offset: offsetAt(start) }];
  // Find IANA offset changes once per query. SQLite groups the projected rows without an Intl call per log.
  for (let cursor = start; cursor < end - 1;) {
    const sample = Math.min(cursor + DAY_MS, end - 1);
    const offset = offsetAt(sample);
    if (offset !== segments[segments.length - 1].offset) {
      let left = cursor;
      let right = sample;
      while (right - left > 1) {
        const mid = left + Math.floor((right - left) / 2);
        if (offsetAt(mid) === offset) right = mid;
        else left = mid;
      }
      segments.push({ start: right, offset });
    }
    cursor = sample;
  }
  return segments;
}

function calendarGroups(from: string, to: string, timeZone: string) {
  const end = Date.parse(to);
  const segments = calendarOffsets(Date.parse(from), end, timeZone);
  const dates = new Set<string>();
  const params: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const stop = segments[index + 1]?.start ?? end;
    const shift = segment.offset * 1000;
    const firstDate = Math.floor((segment.start + shift) / DAY_MS) * DAY_MS;
    for (let day = firstDate; day < stop + shift; day += DAY_MS) dates.add(new Date(day).toISOString().split("T")[0]);
    if (index + 1 < segments.length) params.push(new Date(stop).toISOString());
    params.push(`${segment.offset} seconds`);
  }
  const offsetSql = segments.length === 1 ? "?" : `CASE ${"WHEN time < ? THEN ? ".repeat(segments.length - 1)}ELSE ? END`;
  return { dates: [...dates].sort(), offsetSql, params };
}

/**
 * Time-relative overview block (recent 1m/5m, today, retained). Kept separate
 * from the core snapshot so the worker cache can reuse unchanged aggregates
 * while recomputing these windows against the current clock.
 */
export function readLogStatsOverview(
  db: DatabaseSync,
  options: LogStatsOptions,
  generatedAt: string = new Date().toISOString()
): NonNullable<LogStatsSnapshot["overview"]> {
  return readOverview(db, options.to, generatedAt, options.calendar_tz, options);
}

function readOverview(
  db: DatabaseSync,
  to: string,
  generatedAt: string,
  timeZone: string | undefined,
  scope: StatsScopeInput
): NonNullable<LogStatsSnapshot["overview"]> {
  const end = new Date(to);
  const today = new Date(end);
  if (timeZone) {
    const stop = end.getTime() + 1;
    const segments = calendarOffsets(stop - 2 * DAY_MS, stop, timeZone);
    const midnight = Math.floor((end.getTime() + segments.at(-1)!.offset * 1000) / DAY_MS) * DAY_MS;
    // Midnight can repeat or be skipped: take the first instant covered by the requested date.
    for (const [i, segment] of segments.entries()) {
      const candidate = Math.max(segment.start, midnight - segment.offset * 1000);
      if (candidate < (segments[i + 1]?.start ?? stop) && candidate + segment.offset * 1000 < midnight + DAY_MS) {
        today.setTime(candidate);
        break;
      }
    }
  } else today.setHours(0, 0, 0, 0);
  const generatedAtMs = Date.parse(generatedAt);
  const filter = statsScopeFilter(scope);
  return {
    recent: {
      one_minute: readSummaryMetric(
        db,
        new Date(generatedAtMs - 60_000).toISOString(),
        generatedAt,
        filter
      ),
      five_minutes: readSummary(db, {
        from: new Date(generatedAtMs - 5 * 60_000).toISOString(),
        to: generatedAt,
        ...scopeOptions(scope)
      })
    },
    today: {
      from: today.toISOString(),
      to,
      summary: readSummaryMetric(db, today.toISOString(), to, filter)
    },
    retained: {
      summary: readSummaryMetric(
        db,
        "0000-01-01T00:00:00.000Z",
        "9999-12-31T23:59:59.999Z",
        filter
      )
    }
  };
}

/** The equally long window immediately before the requested range. */
function previousRange(options: Pick<LogStatsOptions, "from" | "to">): { from: string; to: string } {
  const fromMs = Date.parse(options.from);
  const span = Date.parse(options.to) - fromMs;
  return { from: new Date(fromMs - span).toISOString(), to: options.from };
}

function readPreviousPeriod(
  db: DatabaseSync,
  options: LogStatsOptions
): NonNullable<LogStatsSnapshot["previous"]> {
  const range = previousRange(options);
  return {
    ...range,
    summary: readSummary(
      db,
      {
        ...range,
        ...scopeOptions(options)
      },
      readSummaryMetric(db, range.from, range.to, statsScopeFilter(options))
    )
  };
}

function readPreviousUsagePeriod(
  db: DatabaseSync,
  options: LogStatsOptions
): NonNullable<LogUsageStatsSnapshot["previous"]> {
  const range = previousRange(options);
  return {
    ...range,
    summary: readUsageSummary(
      db,
      {
        ...range,
        ...scopeOptions(options)
      },
      readSummaryMetric(db, range.from, range.to, statsScopeFilter(options))
    )
  };
}

function readSummary(db: DatabaseSync, options: LogStatsOptions, metric?: LogStatsMetric): LogStatsSummary {
  const percentiles = readRangePercentiles(db, options);
  return {
    ...readUsageSummary(db, options, metric),
    duration_p50_ms: percentiles.duration_ms.p50,
    duration_p95_ms: percentiles.duration_ms.p95,
    first_token_p50_ms: percentiles.first_token_ms.p50,
    first_token_p95_ms: percentiles.first_token_ms.p95,
    post_first_token_p50_ms: percentiles.post_first_token_ms.p50,
    post_first_token_p95_ms: percentiles.post_first_token_ms.p95,
    generation_p50_tps: percentiles.generation_tps.p50,
    generation_p95_tps: percentiles.generation_tps.p95,
    duration_samples: percentiles.duration_ms.samples,
    first_token_samples: percentiles.first_token_ms.samples,
    post_first_token_samples: percentiles.post_first_token_ms.samples,
    generation_samples: percentiles.generation_tps.samples
  };
}

function readUsageSummary(db: DatabaseSync, options: LogStatsOptions,
  summaryMetric = readSummaryMetric(db, options.from, options.to, statsScopeFilter(options))
): LogUsageStatsSnapshot["summary"] {
  const rangeMinutes = (Date.parse(options.to) - Date.parse(options.from)) / 60_000;
  return {
    ...summaryMetric,
    average_rpm: summaryMetric.requests / rangeMinutes,
    average_tpm: summaryMetric.total_tokens / rangeMinutes
  };
}

function readSummaryMetric(
  db: DatabaseSync,
  from: string,
  to: string,
  filter: StatsScopeFilter = NO_SCOPE_FILTER
): LogStatsMetric {
  const statement = db.prepare(
    `WITH analytics_rows AS (${analyticsRowsSql(filter.sql)}) SELECT ${METRIC_SQL} FROM analytics_rows`
  );
  statement.setReadBigInts(true);
  const row = statement.get(from, to, ...filter.params) as Record<string, unknown>;
  return readMetric(row);
}

/**
 * Search fallback aggregate over rows with a valid web_search_recovery record.
 * The SQL validity rules mirror readWebSearchRecovery: malformed JSON, non-object
 * values and unknown reasons/outcomes are ignored instead of forming buckets.
 */
function readSearchRecoveryStats(db: DatabaseSync, options: LogStatsOptions, filter: StatsScopeFilter): LogSearchRecoveryStats {
  const statement = db.prepare(`
    WITH valid AS (
      SELECT CASE WHEN json_valid(web_search_recovery) THEN
        CASE WHEN json_type(web_search_recovery) = 'object' THEN web_search_recovery END
      END AS raw
      FROM request_logs
      WHERE time >= ? AND time < ?${filter.sql}
    ),
    recovery AS (
      SELECT
        json_extract(raw, '$.reason') AS reason,
        json_extract(raw, '$.outcome') AS outcome,
        CASE WHEN typeof(json_extract(raw, '$.searches')) = 'integer'
            AND json_extract(raw, '$.searches') BETWEEN 0 AND 9007199254740991
          THEN json_extract(raw, '$.searches') ELSE 0 END AS searches,
        CASE WHEN json_type(json_extract(raw, '$.providers')) = 'array'
            AND json_array_length(raw, '$.providers') > 0
          THEN json_extract(raw, '$.providers[' || (json_array_length(raw, '$.providers') - 1) || ']')
        END AS provider
      FROM valid WHERE raw IS NOT NULL
    )
    SELECT reason, outcome, provider, COUNT(*) AS requests, COALESCE(SUM(searches), 0) AS searches
    FROM recovery
    WHERE reason IN (${WEB_SEARCH_RECOVERY_REASONS.map(reason => `'${reason}'`).join(", ")})
      AND outcome IN (${WEB_SEARCH_RECOVERY_OUTCOMES.map(outcome => `'${outcome}'`).join(", ")})
    GROUP BY reason, outcome, provider
  `);
  statement.setReadBigInts(true);
  const rows = statement.all(options.from, options.to, ...filter.params) as Array<Record<string, unknown>>;
  let requests = 0;
  let success = 0;
  let failed = 0;
  let running = 0;
  let searches = 0;
  const reasons = new Map<WebSearchRecoveryReason, { requests: number; failed_requests: number; searches: number }>();
  const providers = new Map<"mysearch" | "tavily", number>();
  for (const row of rows) {
    if (!isWebSearchRecoveryReason(row.reason) || !isWebSearchRecoveryOutcome(row.outcome)) continue;
    const count = readNumber(row.requests);
    const searchCount = readNumber(row.searches);
    requests += count;
    searches += searchCount;
    if (row.outcome === "success") success += count;
    else if (row.outcome === "failed") failed += count;
    else running += count;
    const bucket = reasons.get(row.reason) ?? { requests: 0, failed_requests: 0, searches: 0 };
    bucket.requests += count;
    bucket.searches += searchCount;
    if (row.outcome === "failed") bucket.failed_requests += count;
    reasons.set(row.reason, bucket);
    if (row.provider === "mysearch" || row.provider === "tavily") {
      providers.set(row.provider, (providers.get(row.provider) ?? 0) + count);
    }
  }
  return {
    requests,
    success_requests: success,
    failed_requests: failed,
    running_requests: running,
    searches,
    reasons: [...reasons.entries()]
      .sort((left, right) => right[1].requests - left[1].requests || left[0].localeCompare(right[0]))
      .map(([reason, bucket]) => ({ reason, ...bucket })),
    providers: [...providers.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([provider, count]) => ({ provider, requests: count }))
  };
}

function readMetric(row: Record<string, unknown>): LogStatsMetric {
  return {
    requests: readNumber(row.requests),
    normal_requests: readNumber(row.normal_requests),
    error_requests: readNumber(row.error_requests),
    usage_observed_requests: readNumber(row.usage_observed_requests),
    input_tokens: readNumber(row.input_tokens),
    output_tokens: readNumber(row.output_tokens),
    cache_read_tokens: readNumber(row.cache_read_tokens),
    cache_creation_tokens: readNumber(row.cache_creation_tokens),
    reasoning_tokens: readNumber(row.reasoning_tokens),
    total_tokens: readNumber(row.total_tokens),
    average_duration_ms: readFiniteNumber(row.average_duration_ms),
    average_first_token_ms: readFiniteNumber(row.average_first_token_ms),
    average_post_first_token_ms: readFiniteNumber(row.average_post_first_token_ms),
    average_generation_tps: readFiniteNumber(row.average_generation_tps)
  };
}

/** Base `by_endpoint` row shared by both views; the full view adds percentiles and samples. */
function endpointBase(row: Record<string, unknown>): LogStatsSnapshot["by_endpoint"][number] {
  return {
    endpoint: readString(row.key1) ?? "未知端点",
    requests: readNumber(row.requests),
    error_requests: readNumber(row.error_requests),
    total_tokens: readNumber(row.total_tokens),
    average_duration_ms: readFiniteNumber(row.average_duration_ms),
    average_first_token_ms: readFiniteNumber(row.average_first_token_ms),
    average_post_first_token_ms: readFiniteNumber(row.average_post_first_token_ms)
  };
}

type PercentileColumn = "duration_ms" | "first_token_ms" | "post_first_token_ms" | "generation_tps";

interface PercentileSummary {
  p50: number | null;
  p95: number | null;
  samples: number;
}

type PercentileSet = Record<PercentileColumn, PercentileSummary>;
type PercentilePair = Pick<PercentileSummary, "p50" | "p95">;
type TrendPercentileBucket = Partial<Record<PercentileColumn, PercentilePair>>;

const PERCENTILE_COLUMNS: readonly PercentileColumn[] = [
  "duration_ms",
  "first_token_ms",
  "post_first_token_ms",
  "generation_tps"
];

// Each latency percentile reads one closed set of columns: the two stored
// samples plus the derived post-first-token tail, which reuses the shared
// filter expression so its valid rows match the log filter exactly. The
// generation rate derives from the stored generation sample under the same
// validity rules as the per-log label.
const PERCENTILE_BASE_SQL = `
  duration_ms,
  first_token_ms,
  ${LOG_POST_FIRST_TOKEN_MS_SQL} AS post_first_token_ms,
  ${LOG_GENERATION_TPS_SQL} AS generation_tps
`;

const PERCENTILE_VALID_SQL: Record<PercentileColumn, string> = {
  duration_ms: "typeof(duration_ms) IN ('integer', 'real') AND duration_ms >= 0",
  first_token_ms: "typeof(first_token_ms) IN ('integer', 'real') AND first_token_ms >= 0",
  post_first_token_ms: "post_first_token_ms IS NOT NULL",
  generation_tps: "generation_tps IS NOT NULL"
};

const PERCENTILE_RANK_SQL = `
  MAX(CASE WHEN row_number = CAST(row_count * 0.50 + 0.999999 AS INTEGER) THEN value END) AS p50,
  MAX(CASE WHEN row_number = CAST(row_count * 0.95 + 0.999999 AS INTEGER) THEN value END) AS p95
`;

function emptyPercentileSet(): PercentileSet {
  return {
    duration_ms: { p50: null, p95: null, samples: 0 },
    first_token_ms: { p50: null, p95: null, samples: 0 },
    post_first_token_ms: { p50: null, p95: null, samples: 0 },
    generation_tps: { p50: null, p95: null, samples: 0 }
  };
}

function readPercentileSummary(row: Record<string, unknown> | undefined): PercentileSummary {
  return {
    p50: readNullableNumber(row?.p50),
    p95: readNullableNumber(row?.p95),
    samples: readNumber(row?.samples)
  };
}

function percentileMetric(value: unknown): PercentileColumn | null {
  return typeof value === "string" && (PERCENTILE_COLUMNS as readonly string[]).includes(value)
    ? value as PercentileColumn
    : null;
}

// One scan serves all four metrics: the filtered rows are materialized once and
// each metric ranks its own valid subset inside the same query. Before this,
// every snapshot walked the range four times per shape (summary, model,
// endpoint, trend) for the same window.
function readRangePercentiles(db: DatabaseSync, options: LogStatsOptions): PercentileSet {
  const filter = statsScopeFilter(options);
  const branches = PERCENTILE_COLUMNS.map((column) => `
    SELECT '${column}' AS metric, ${column} AS value,
      ROW_NUMBER() OVER (ORDER BY ${column}) AS row_number,
      COUNT(*) OVER () AS row_count
    FROM base WHERE ${PERCENTILE_VALID_SQL[column]}`).join(" UNION ALL ");
  const rows = db.prepare(`
    WITH base AS MATERIALIZED (
      SELECT ${PERCENTILE_BASE_SQL}
      FROM request_logs
      WHERE time >= ? AND time < ?${filter.sql}
    ),
    ranked AS (${branches})
    SELECT metric, ${PERCENTILE_RANK_SQL}, MAX(row_count) AS samples
    FROM ranked GROUP BY metric
  `).all(options.from, options.to, ...filter.params) as Array<Record<string, unknown>>;
  const set = emptyPercentileSet();
  for (const row of rows) {
    const metric = percentileMetric(row.metric);
    if (metric) set[metric] = readPercentileSummary(row);
  }
  return set;
}

// Per-partition latency percentiles use the same rank formula as the range
// percentiles, partitioned by the dimension's grouping expression so a
// partition's P50/P95 matches the range percentiles when it is the only
// partition. The model and endpoint dimensions share one scan: both keys are
// projected once and each metric ranks them in its own branch.
const DIMENSION_PERCENTILE_KEYS = [
  { dimension: "model", keyColumn: "model_key" },
  { dimension: "endpoint", keyColumn: "endpoint_key" }
] as const;

function readDimensionPercentiles(
  db: DatabaseSync,
  options: LogStatsOptions
): { byModel: Map<string | null, PercentileSet>; byEndpoint: Map<string | null, PercentileSet> } {
  const filter = statsScopeFilter(options);
  const branches = DIMENSION_PERCENTILE_KEYS.flatMap(({ dimension, keyColumn }) =>
    PERCENTILE_COLUMNS.map((column) => `
      SELECT '${dimension}' AS dimension, '${column}' AS metric, ${keyColumn} AS partition_key, ${column} AS value,
        ROW_NUMBER() OVER (PARTITION BY ${keyColumn} ORDER BY ${column}) AS row_number,
        COUNT(*) OVER (PARTITION BY ${keyColumn}) AS row_count
      FROM base WHERE ${PERCENTILE_VALID_SQL[column]}`)).join(" UNION ALL ");
  const rows = db.prepare(`
    WITH base AS MATERIALIZED (
      SELECT (${LOG_EFFECTIVE_MODEL_SQL}) AS model_key, (${LOG_DISPLAY_ENDPOINT_SQL}) AS endpoint_key, ${PERCENTILE_BASE_SQL}
      FROM request_logs
      WHERE time >= ? AND time < ?${filter.sql}
    ),
    ranked AS (${branches})
    SELECT dimension, metric, partition_key, ${PERCENTILE_RANK_SQL}, MAX(row_count) AS samples
    FROM ranked GROUP BY dimension, metric, partition_key
  `).all(options.from, options.to, ...filter.params) as Array<Record<string, unknown>>;
  const byModel = new Map<string | null, PercentileSet>();
  const byEndpoint = new Map<string | null, PercentileSet>();
  for (const row of rows) {
    const metric = percentileMetric(row.metric);
    if (!metric) continue;
    const target = row.dimension === "model" ? byModel : row.dimension === "endpoint" ? byEndpoint : null;
    if (!target) continue;
    const key = readString(row.partition_key);
    let set = target.get(key);
    if (!set) {
      set = emptyPercentileSet();
      target.set(key, set);
    }
    set[metric] = readPercentileSummary(row);
  }
  return { byModel, byEndpoint };
}

// Per-bucket latency percentiles use the same closed-set columns and rank
// formula as the range percentiles, partitioned by UTC hour and (when
// calendar_tz is set) by the viewer's calendar day. One pass over the range
// produces every metric and both partitions so hourly and daily trend rows
// carry exact percentiles rather than an average of bucket averages. Rows
// without a valid sample for a closed-set column are excluded from that
// bucket's count.
function readTrendPercentiles(
  db: DatabaseSync,
  options: LogStatsOptions,
  calendar: ReturnType<typeof calendarGroups> | null
): { hourly: Map<string, TrendPercentileBucket>; daily: Map<string, TrendPercentileBucket> } {
  const filter = statsScopeFilter(options);
  const branches: string[] = [];
  for (const column of PERCENTILE_COLUMNS) {
    const valid = PERCENTILE_VALID_SQL[column];
    branches.push(`
      SELECT '${column}' AS metric, 'hour' AS kind, hour AS key, ${column} AS value,
        ROW_NUMBER() OVER (PARTITION BY hour ORDER BY ${column}) AS row_number,
        COUNT(*) OVER (PARTITION BY hour) AS row_count
      FROM base WHERE ${valid}`);
    if (calendar) {
      branches.push(`
        SELECT '${column}' AS metric, 'day' AS kind, day AS key, ${column} AS value,
          ROW_NUMBER() OVER (PARTITION BY day ORDER BY ${column}) AS row_number,
          COUNT(*) OVER (PARTITION BY day) AS row_count
        FROM base WHERE ${valid}`);
    }
  }
  // calendar.offsetSql placeholders appear in the SELECT list before the
  // WHERE placeholders, so its params are bound first; the route scope binds
  // after the range placeholders.
  const rows = db.prepare(`
    WITH base AS MATERIALIZED (
      SELECT
        substr(time, 1, 13) AS hour,
        ${calendar ? `date(time, ${calendar.offsetSql})` : "NULL"} AS day,
        ${PERCENTILE_BASE_SQL}
      FROM request_logs
      WHERE time >= ? AND time < ?${filter.sql}
    ),
    ranked AS (${branches.join(" UNION ALL ")})
    SELECT metric, kind, key, ${PERCENTILE_RANK_SQL}
    FROM ranked GROUP BY metric, kind, key
  `).all(...(calendar ? calendar.params : []), options.from, options.to, ...filter.params) as Array<Record<string, unknown>>;
  const hourly = new Map<string, TrendPercentileBucket>();
  const daily = new Map<string, TrendPercentileBucket>();
  for (const row of rows) {
    const metric = percentileMetric(row.metric);
    if (!metric) continue;
    const entry = { p50: readNullableNumber(row.p50), p95: readNullableNumber(row.p95) };
    const target = row.kind === "hour" ? hourly : row.kind === "day" ? daily : null;
    if (!target) continue;
    const key = row.kind === "hour" ? `${String(row.key)}:00:00.000Z` : String(row.key);
    const bucket = target.get(key) ?? {};
    bucket[metric] = entry;
    target.set(key, bucket);
  }
  return { hourly, daily };
}

function readNumber(value: unknown): number {
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new RangeError("Log statistics exceed the safe integer range.");
    }
    value = Number(value);
  }
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError("Log statistics exceed the safe integer range.");
  }
  return readNullableNumber(value) ?? 0;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readHistogram(rows: Array<Record<string, unknown>>): LogDurationBucket[] {
  return DURATION_BUCKETS.map((bucket, index) => {
    const row = rows.find(candidate => candidate.key1 === String(index));
    return {
      min_ms: bucket.min_ms,
      max_ms: bucket.max_ms,
      requests: row ? readNumber(row.requests) : 0,
      error_requests: row ? readNumber(row.error_requests) : 0
    };
  });
}

function readSpeedHistogram(rows: Array<Record<string, unknown>>): LogSpeedBucket[] {
  return GENERATION_TPS_BUCKETS.map((bucket, index) => {
    const row = rows.find(candidate => candidate.key1 === String(index));
    return {
      min_tps: bucket.min_tps,
      max_tps: bucket.max_tps,
      requests: row ? readNumber(row.requests) : 0,
      error_requests: row ? readNumber(row.error_requests) : 0
    };
  });
}

type SlowestRequest = LogStatsSnapshot["slowest_requests"][number];
type SlowestGenerationRequest = LogStatsSnapshot["slowest_generation_requests"][number];

const SLOWEST_QUERIES = {
  duration: { column: "duration_ms", where: "duration_ms IS NOT NULL", direction: "DESC" },
  first_token: {
    column: "first_token_ms",
    where: "first_token_ms IS NOT NULL AND duration_ms IS NOT NULL",
    direction: "DESC"
  },
  post_first_token: { column: "post_first_token_ms", where: "post_first_token_ms IS NOT NULL", direction: "DESC" },
  generation: { column: "generation_tps", where: "generation_tps IS NOT NULL", direction: "ASC" }
} as const;

type SlowestKind = keyof typeof SLOWEST_QUERIES;

// The four "slowest" lists share one scan: analytics_rows is materialized once
// and each list ranks its own valid subset in a branch, keeping its top rows
// with an explicit position so branch output order never matters.
function readSlowestLists(
  db: DatabaseSync,
  options: LogStatsOptions
): {
  duration: SlowestRequest[];
  first_token: SlowestRequest[];
  post_first_token: SlowestRequest[];
  generation: SlowestGenerationRequest[];
} {
  const filter = statsScopeFilter(options);
  const kinds = Object.keys(SLOWEST_QUERIES) as SlowestKind[];
  const branches = kinds.map((kind) => {
    const query = SLOWEST_QUERIES[kind];
    return `${kind} AS (
      SELECT '${kind}' AS kind, ranked.position, ranked.request_id, ranked.time, ranked.status, ranked.route,
        ranked.endpoint, ranked.response_model, ranked.is_error, ranked.duration_ms, ranked.first_token_ms,
        ranked.generation_tps
      FROM (
        SELECT request_id, time, status, route, endpoint, response_model, is_error, duration_ms, first_token_ms,
          generation_tps,
          ROW_NUMBER() OVER (ORDER BY ${query.column} ${query.direction}, time DESC, request_id) AS position
        FROM analytics_rows
        WHERE ${query.where}
      ) AS ranked
      WHERE ranked.position <= ${SLOWEST_REQUEST_LIMIT}
    )`;
  }).join(",\n    ");
  const rows = db.prepare(`
    WITH analytics_rows AS MATERIALIZED (${analyticsRowsSql(filter.sql)}),
    ${branches}
    SELECT * FROM ${kinds.join(" UNION ALL SELECT * FROM ")}
  `).all(options.from, options.to, ...filter.params) as Array<Record<string, unknown>>;
  const lists = {
    duration: [] as SlowestRequest[],
    first_token: [] as SlowestRequest[],
    post_first_token: [] as SlowestRequest[],
    generation: [] as SlowestGenerationRequest[]
  };
  const ranked = rows
    .map((row) => ({ row, kind: slowestKind(row.kind), position: readNumber(row.position) }))
    .filter((entry): entry is { row: Record<string, unknown>; kind: SlowestKind; position: number } => entry.kind !== null)
    .sort((left, right) => left.position - right.position);
  for (const { row, kind } of ranked) {
    if (kind === "generation") {
      lists.generation.push({ ...readSlowestRow(row), generation_tps: readFiniteNumber(row.generation_tps) ?? 0 });
    } else {
      lists[kind].push(readSlowestRow(row));
    }
  }
  return lists;
}

function slowestKind(value: unknown): SlowestKind | null {
  return typeof value === "string" && Object.hasOwn(SLOWEST_QUERIES, value) ? value as SlowestKind : null;
}

function readSlowestRow(row: Record<string, unknown>): LogStatsSnapshot["slowest_requests"][number] {
  return {
    request_id: String(row.request_id),
    time: String(row.time),
    status: readNumber(row.status),
    route: normalizeRoute(row.route),
    endpoint: readString(row.endpoint) ?? "未知端点",
    response_model: readString(row.response_model),
    duration_ms: readFiniteNumber(row.duration_ms) ?? 0,
    first_token_ms: readFiniteNumber(row.first_token_ms),
    is_error: readNumber(row.is_error) === 1
  };
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readOutcome(value: unknown): StreamOutcome | null {
  return isStreamOutcome(value) ? value : null;
}

function readResultCategory(value: unknown): RequestResultCategory | null {
  return isRequestResultCategory(value) ? value : null;
}
