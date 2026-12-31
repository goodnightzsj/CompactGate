/** SQL vocabulary for the log statistics snapshot: token projection, metric
 * aggregates and histogram bucket keys shared by the stats queries. */
import { CLAUDE_SCENES } from "../shared/claude-scheduling.js";
import { REQUEST_RESULT_CATEGORIES } from "../shared/result-category.js";
import { STREAM_OUTCOMES } from "../shared/stream-outcome.js";
import { WEB_SEARCH_RECOVERY_OUTCOMES, WEB_SEARCH_RECOVERY_REASONS } from "../shared/web-search-recovery.js";
import type { LogDurationBucket, LogSpeedBucket } from "../shared/types.js";
import {
  LOG_DISPLAY_ENDPOINT_SQL,
  LOG_EFFECTIVE_MODEL_SQL,
  LOG_ERROR_SUMMARY_SQL,
  LOG_GENERATION_TPS_SQL,
  LOG_POST_FIRST_TOKEN_MS_SQL,
  LOG_STANDALONE_ERROR_SQL
} from "./logger-helpers.js";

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

// The row projection the snapshot query reads; `filterSql` appends the route
// scope right after the two range placeholders (see statsScopeFilter). The
// overview windows, summary metric and slowest lists build narrower projections.
export const analyticsRowsSql = (filterSql: string) => `
    SELECT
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

// Aggregate-only projection: just the columns METRIC_SQL reads (plus `time`
// for the overview window branches), so the retained-range overview and the
// single-row summary metric do not carry unused request metadata.
export const metricRowsSql = (filterSql: string) => `
    SELECT
      time,
      CASE WHEN ${LOG_STANDALONE_ERROR_SQL} THEN 1 ELSE 0 END AS is_error,
      CASE WHEN typeof(duration_ms) IN ('integer', 'real') AND duration_ms >= 0 THEN duration_ms END AS duration_ms,
      CASE WHEN typeof(first_token_ms) IN ('integer', 'real') AND first_token_ms >= 0 THEN first_token_ms END AS first_token_ms,
      ${LOG_POST_FIRST_TOKEN_MS_SQL} AS post_first_token_ms,
      CASE WHEN ${USAGE_OBSERVED} THEN 1 ELSE 0 END AS usage_observed,
      ${TOTAL_INPUT} AS input_tokens,
      ${OUTPUT} AS output_tokens,
      ${CACHE_READ_TOTAL} AS cache_read_tokens,
      ${CACHE_CREATION} AS cache_creation_tokens,
      ${REASONING} AS reasoning_tokens,
      ${EFFECTIVE_TOTAL} AS total_tokens,
      ${LOG_GENERATION_TPS_SQL} AS generation_tps
    FROM request_logs
    WHERE time >= ? AND time < ?${filterSql}
`;

const METRIC_COLUMNS = [
  "requests",
  "normal_requests",
  "error_requests",
  "usage_observed_requests",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "reasoning_tokens",
  "total_tokens",
  "average_duration_ms",
  "average_first_token_ms",
  "average_post_first_token_ms",
  "average_generation_tps"
] as const;

type MetricColumn = typeof METRIC_COLUMNS[number];

const METRIC_EXPRESSIONS: Record<MetricColumn, string> = {
  requests: "COUNT(*)",
  normal_requests: "COALESCE(SUM(CASE WHEN is_error = 0 THEN 1 ELSE 0 END), 0)",
  error_requests: "COALESCE(SUM(is_error), 0)",
  usage_observed_requests: "COALESCE(SUM(usage_observed), 0)",
  input_tokens: "COALESCE(SUM(input_tokens), 0)",
  output_tokens: "COALESCE(SUM(output_tokens), 0)",
  cache_read_tokens: "COALESCE(SUM(cache_read_tokens), 0)",
  cache_creation_tokens: "COALESCE(SUM(cache_creation_tokens), 0)",
  reasoning_tokens: "COALESCE(SUM(reasoning_tokens), 0)",
  total_tokens: "COALESCE(SUM(total_tokens), 0)",
  average_duration_ms: "AVG(duration_ms)",
  average_first_token_ms: "AVG(first_token_ms)",
  average_post_first_token_ms: "AVG(post_first_token_ms)",
  average_generation_tps: "AVG(generation_tps)"
};

/** Full metric aggregate row for queries whose readers consume every column. */
export const METRIC_SQL = METRIC_COLUMNS
  .map((column) => `${METRIC_EXPRESSIONS[column]} AS ${column}`)
  .join(",\n  ");

/** Aggregate only the listed metric columns; the rest stay NULL so the UNION
 * row keeps its full 14-column shape without computing unused sums or averages. */
function metricSql(columns: readonly MetricColumn[]): string {
  const computed = new Set(columns);
  return METRIC_COLUMNS
    .map((column) => computed.has(column) ? `${METRIC_EXPRESSIONS[column]} AS ${column}` : `NULL AS ${column}`)
    .join(", ");
}

// Metric subsets each snapshot dimension's reader consumes.
const MODEL_METRIC_COLUMNS: readonly MetricColumn[] = [
  "requests", "error_requests", "usage_observed_requests", "input_tokens", "output_tokens",
  "cache_read_tokens", "cache_creation_tokens", "reasoning_tokens", "total_tokens",
  "average_duration_ms", "average_first_token_ms", "average_post_first_token_ms", "average_generation_tps"
];
const PROFILE_METRIC_COLUMNS: readonly MetricColumn[] = [
  "requests", "error_requests", "usage_observed_requests", "input_tokens", "output_tokens",
  "cache_read_tokens", "cache_creation_tokens", "reasoning_tokens", "total_tokens",
  "average_duration_ms", "average_generation_tps"
];
const ENDPOINT_METRIC_COLUMNS: readonly MetricColumn[] = [
  "requests", "error_requests", "total_tokens", "average_duration_ms", "average_first_token_ms",
  "average_post_first_token_ms"
];
const BUCKET_METRIC_COLUMNS: readonly MetricColumn[] = [
  "requests", "error_requests", "total_tokens", "average_duration_ms"
];
const COUNT_METRIC_COLUMNS: readonly MetricColumn[] = ["requests", "error_requests"];

// Unknown legacy values fold into the unrecorded (null) outcome bucket.
const STREAM_OUTCOME_SQL = STREAM_OUTCOMES.map((outcome) => `'${outcome}'`).join(", ");
const RESULT_CATEGORY_SQL = REQUEST_RESULT_CATEGORIES.map((category) => `'${category}'`).join(", ");
// Only known scenes form buckets; unknown or legacy values stay out of by_scene.
const CLAUDE_SCENE_SQL = CLAUDE_SCENES.map((scene) => `'${scene}'`).join(", ");

/** Full analytics snapshot: one materialized row projection feeding every
 * dimension aggregate, with optional calendar-day, model-option and non-usage
 * branches. The model-option branch is only valid when the caller's filter has
 * no model condition (its scope then matches the picker's scope). */
export function statsSnapshotSql(
  filterSql: string,
  calendarOffsetSql: string | null,
  view?: "usage",
  includeModelOptions = false
): string {
  return `
    WITH analytics_rows AS MATERIALIZED (${analyticsRowsSql(filterSql)})
    SELECT 'summary' AS dimension, NULL AS key1, NULL AS key2, NULL AS key3, NULL AS key4, ${METRIC_SQL} FROM analytics_rows
    UNION ALL SELECT 'trend', * FROM (
      SELECT substr(time, 1, 13) || ':00:00.000Z' AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY key1 ORDER BY key1
    )
    ${calendarOffsetSql ? `UNION ALL SELECT 'day', * FROM (
      SELECT date(time, ${calendarOffsetSql}) AS key1, NULL, NULL, NULL, ${METRIC_SQL}
      FROM analytics_rows GROUP BY key1
    )` : ""}
    UNION ALL SELECT 'model', * FROM (
      SELECT response_model AS key1, NULL, NULL, NULL, ${metricSql(MODEL_METRIC_COLUMNS)}
      FROM analytics_rows GROUP BY response_model ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'endpoint', * FROM (
      SELECT endpoint AS key1, NULL, NULL, NULL, ${metricSql(ENDPOINT_METRIC_COLUMNS)}
      FROM analytics_rows GROUP BY endpoint ORDER BY requests DESC, key1 LIMIT 8
    )
    UNION ALL SELECT 'profile', * FROM (
      SELECT profile_id AS key1, MAX(profile_name) AS key2, NULL, NULL, ${metricSql(PROFILE_METRIC_COLUMNS)}
      FROM analytics_rows GROUP BY profile_id ORDER BY requests DESC, key1 LIMIT 12
    )
    ${includeModelOptions ? `UNION ALL SELECT 'model_option', * FROM (
      SELECT response_model AS key1, NULL, NULL, NULL, COUNT(*) AS requests, 0 AS normal_requests,
        0 AS error_requests, 0 AS usage_observed_requests, 0 AS input_tokens, 0 AS output_tokens,
        0 AS cache_read_tokens, 0 AS cache_creation_tokens, 0 AS reasoning_tokens, 0 AS total_tokens,
        NULL AS average_duration_ms, NULL AS average_first_token_ms, NULL AS average_post_first_token_ms,
        NULL AS average_generation_tps
      FROM analytics_rows GROUP BY response_model
    )` : ""}
    ${view === "usage" ? "" : `
    UNION ALL SELECT 'status', * FROM (
      SELECT CAST(status AS TEXT) AS key1, NULL, NULL, NULL, ${metricSql(BUCKET_METRIC_COLUMNS)}
      FROM analytics_rows GROUP BY status ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'credential', * FROM (
      SELECT key_name AS key1, NULL, NULL, NULL, ${metricSql(BUCKET_METRIC_COLUMNS)}
      FROM analytics_rows GROUP BY key_name ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'outcome', * FROM (
      SELECT CASE WHEN stream_outcome IN (${STREAM_OUTCOME_SQL}) THEN stream_outcome ELSE NULL END AS key1,
        NULL, NULL, NULL, ${metricSql(BUCKET_METRIC_COLUMNS)}
      FROM analytics_rows GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'result_category', * FROM (
      SELECT CASE WHEN result_category IN (${RESULT_CATEGORY_SQL}) THEN result_category ELSE NULL END AS key1,
        NULL, NULL, NULL, ${metricSql(BUCKET_METRIC_COLUMNS)}
      FROM analytics_rows GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'scene', * FROM (
      SELECT claude_scene AS key1, NULL, NULL, NULL, ${metricSql(BUCKET_METRIC_COLUMNS)}
      FROM analytics_rows WHERE claude_scene IN (${CLAUDE_SCENE_SQL})
      GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'scene_trend', * FROM (
      SELECT substr(time, 1, 13) || ':00:00.000Z' AS key1, claude_scene AS key2, NULL, NULL, ${metricSql(COUNT_METRIC_COLUMNS)}
      FROM analytics_rows WHERE claude_scene IN (${CLAUDE_SCENE_SQL})
      GROUP BY key1, key2 ORDER BY key1, key2
    )
    UNION ALL SELECT 'error', * FROM (
      SELECT ${LOG_ERROR_SUMMARY_SQL} AS key1, NULL, NULL, NULL, ${metricSql(BUCKET_METRIC_COLUMNS)}
      FROM analytics_rows WHERE ${LOG_ERROR_SUMMARY_SQL} IS NOT NULL
      GROUP BY key1 ORDER BY requests DESC, key1 LIMIT 12
    )
    UNION ALL SELECT 'duration', * FROM (
      SELECT ${DURATION_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${metricSql(COUNT_METRIC_COLUMNS)}
      FROM analytics_rows WHERE duration_ms IS NOT NULL GROUP BY key1
    )
    UNION ALL SELECT 'first_token', * FROM (
      SELECT ${FIRST_TOKEN_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${metricSql(COUNT_METRIC_COLUMNS)}
      FROM analytics_rows WHERE first_token_ms IS NOT NULL GROUP BY key1
    )
    UNION ALL SELECT 'post_first_token', * FROM (
      SELECT ${POST_FIRST_TOKEN_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${metricSql(COUNT_METRIC_COLUMNS)}
      FROM analytics_rows WHERE post_first_token_ms IS NOT NULL GROUP BY key1
    )
    UNION ALL SELECT 'generation_tps', * FROM (
      SELECT ${GENERATION_TPS_BUCKET_KEY_SQL} AS key1, NULL, NULL, NULL, ${metricSql(COUNT_METRIC_COLUMNS)}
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
  `;
}

/** Rolling overview windows over a bounded recent range. The retained-range
 * aggregate runs separately through summaryMetricSql without materializing the
 * whole table. */
export function overviewWindowsSql(filterSql: string): string {
  return `
    WITH analytics_rows AS MATERIALIZED (${metricRowsSql(filterSql)})
    SELECT 'one_minute' AS dimension, ${METRIC_SQL} FROM analytics_rows WHERE time >= ? AND time < ?
    UNION ALL SELECT 'five_minutes', ${METRIC_SQL} FROM analytics_rows WHERE time >= ? AND time < ?
    UNION ALL SELECT 'today', ${METRIC_SQL} FROM analytics_rows WHERE time >= ? AND time < ?
  `;
}

/** Every model in the current route/scene/profile/status scope for the picker. */
export function modelOptionsSql(filterSql: string): string {
  return `
    SELECT (${LOG_EFFECTIVE_MODEL_SQL}) AS model, COUNT(*) AS requests
    FROM request_logs
    WHERE time >= ? AND time < ?${filterSql}
    GROUP BY 1
    ORDER BY requests DESC, model IS NULL, model ASC
  `;
}

/** Single-row metric aggregate over one range and scope. */
export function summaryMetricSql(filterSql: string): string {
  return `WITH analytics_rows AS (${metricRowsSql(filterSql)}) SELECT ${METRIC_SQL} FROM analytics_rows`;
}

/** Oldest and newest recorded log timestamps across the whole table. */
export const RETAINED_RANGE_SQL = `SELECT (SELECT MIN(time) FROM request_logs) AS oldest_at,
      (SELECT MAX(time) FROM request_logs) AS newest_at`;

const SLOWEST_REQUEST_LIMIT = 5;

/** Rank columns and validity rules for the four slowest lists. */
export const SLOWEST_QUERIES = {
  duration: { column: "duration_ms", where: "duration_ms IS NOT NULL", direction: "DESC" },
  first_token: {
    column: "first_token_ms",
    where: "first_token_ms IS NOT NULL AND duration_ms IS NOT NULL",
    direction: "DESC"
  },
  post_first_token: { column: "post_first_token_ms", where: "post_first_token_ms IS NOT NULL", direction: "DESC" },
  generation: { column: "generation_tps", where: "generation_tps IS NOT NULL", direction: "ASC" }
} as const;

export type SlowestKind = keyof typeof SLOWEST_QUERIES;

/** The four "slowest" lists share one scan: their own narrow row projection is
 * materialized once (no token/usage/scene columns are read here) and each list
 * keeps its top rows in a branch with an inner ORDER BY ... LIMIT (a bounded
 * top-N sort instead of ranking the whole range) and an outer ROW_NUMBER
 * position so branch output order never matters. */
export function slowestListsSql(filterSql: string): string {
  const kinds = Object.keys(SLOWEST_QUERIES) as SlowestKind[];
  const branches = kinds.map((kind) => {
    const query = SLOWEST_QUERIES[kind];
    const order = `${query.column} ${query.direction}, time DESC, request_id`;
    return `${kind} AS (
      SELECT '${kind}' AS kind, ROW_NUMBER() OVER (ORDER BY ${order}) AS position,
        request_id, time, status, route, endpoint, response_model, is_error, duration_ms, first_token_ms,
        generation_tps
      FROM (
        SELECT request_id, time, status, route, endpoint, response_model, is_error, duration_ms, first_token_ms,
          post_first_token_ms, generation_tps
        FROM analytics_rows
        WHERE ${query.where}
        ORDER BY ${order}
        LIMIT ${SLOWEST_REQUEST_LIMIT}
      )
    )`;
  }).join(",\n    ");
  return `
    WITH analytics_rows AS MATERIALIZED (
      SELECT request_id, time, status, route,
        ${LOG_DISPLAY_ENDPOINT_SQL} AS endpoint,
        ${LOG_EFFECTIVE_MODEL_SQL} AS response_model,
        CASE WHEN ${LOG_STANDALONE_ERROR_SQL} THEN 1 ELSE 0 END AS is_error,
        CASE WHEN typeof(duration_ms) IN ('integer', 'real') AND duration_ms >= 0 THEN duration_ms END AS duration_ms,
        CASE WHEN typeof(first_token_ms) IN ('integer', 'real') AND first_token_ms >= 0 THEN first_token_ms END AS first_token_ms,
        ${LOG_POST_FIRST_TOKEN_MS_SQL} AS post_first_token_ms,
        ${LOG_GENERATION_TPS_SQL} AS generation_tps
      FROM request_logs
      WHERE time >= ? AND time < ?${filterSql}
    ),
    ${branches}
    SELECT * FROM ${kinds.join(" UNION ALL SELECT * FROM ")}
  `;
}

/**
 * Search fallback aggregate over rows with a valid web_search_recovery record.
 * The SQL validity rules mirror readWebSearchRecovery: malformed JSON, non-object
 * values and unknown reasons/outcomes are ignored instead of forming buckets.
 */
export function searchRecoverySql(filterSql: string): string {
  return `
    WITH valid AS (
      SELECT CASE WHEN json_valid(web_search_recovery) THEN
        CASE WHEN json_type(web_search_recovery) = 'object' THEN web_search_recovery END
      END AS raw
      FROM request_logs
      WHERE time >= ? AND time < ?${filterSql}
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
  `;
}

// Ascending total-duration buckets; the SQL CASE keys and the response rows
// both come from this list so their boundaries cannot drift apart.
export const DURATION_BUCKETS: ReadonlyArray<Pick<LogDurationBucket, "min_ms" | "max_ms">> = [
  { min_ms: 0, max_ms: 100 },
  { min_ms: 100, max_ms: 300 },
  { min_ms: 300, max_ms: 1_000 },
  { min_ms: 1_000, max_ms: 3_000 },
  { min_ms: 3_000, max_ms: 10_000 },
  { min_ms: 10_000, max_ms: 30_000 },
  { min_ms: 30_000, max_ms: null }
];
/** SQL CASE key over ascending upper bounds; the last bucket is open-ended. */
function bucketKeySql(column: string, upperBounds: ReadonlyArray<number | null>): string {
  return `CASE ${upperBounds.map((max, index) =>
    max === null ? `ELSE '${index}'` : `WHEN ${column} < ${max} THEN '${index}'`
  ).join(" ")} END`;
}
export const DURATION_BUCKET_KEY_SQL = bucketKeySql("duration_ms", DURATION_BUCKETS.map(bucket => bucket.max_ms));
// First-token latency reuses the total-duration boundaries so both histograms
// share one axis and bucket labels.
export const FIRST_TOKEN_BUCKET_KEY_SQL = bucketKeySql("first_token_ms", DURATION_BUCKETS.map(bucket => bucket.max_ms));
// Post-first-token latency (duration minus first token) shares the same axis too.
export const POST_FIRST_TOKEN_BUCKET_KEY_SQL = bucketKeySql("post_first_token_ms", DURATION_BUCKETS.map(bucket => bucket.max_ms));
// Generation-rate buckets in ascending tokens per second; the SQL CASE keys and
// the response rows both come from this list so their boundaries cannot drift.
export const GENERATION_TPS_BUCKETS: ReadonlyArray<Pick<LogSpeedBucket, "min_tps" | "max_tps">> = [
  { min_tps: 0, max_tps: 10 },
  { min_tps: 10, max_tps: 30 },
  { min_tps: 30, max_tps: 60 },
  { min_tps: 60, max_tps: 120 },
  { min_tps: 120, max_tps: 240 },
  { min_tps: 240, max_tps: null }
];
export const GENERATION_TPS_BUCKET_KEY_SQL = bucketKeySql("generation_tps", GENERATION_TPS_BUCKETS.map(bucket => bucket.max_tps));
