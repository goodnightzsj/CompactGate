/** SQL vocabulary for the log statistics snapshot: token projection, metric
 * aggregates and histogram bucket keys shared by the stats queries. */
import type { LogDurationBucket, LogSpeedBucket } from "../shared/types.js";
import {
  LOG_DISPLAY_ENDPOINT_SQL,
  LOG_EFFECTIVE_MODEL_SQL,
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

// The row projection every stats query shares; `filterSql` appends the route
// scope right after the two range placeholders (see statsScopeFilter).
export const analyticsRowsSql = (filterSql: string) => `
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

export const METRIC_SQL = `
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
