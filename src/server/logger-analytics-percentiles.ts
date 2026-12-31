import type { DatabaseSync } from "node:sqlite";
import {
  LOG_DISPLAY_ENDPOINT_SQL,
  LOG_EFFECTIVE_MODEL_SQL,
  LOG_GENERATION_TPS_SQL,
  LOG_POST_FIRST_TOKEN_MS_SQL,
  readNullableNumber,
  readNumber
} from "./logger-helpers.js";
import { METRIC_COLUMN_NAMES, METRIC_SQL, analyticsRowsSql } from "./logger-analytics-sql.js";

/**
 * Latency percentile engine shared by every stats snapshot shape. All queries
 * read the same closed set of four columns and rank with the same formula, so
 * a partition's P50/P95 matches the range percentiles when it is the only
 * partition and trend buckets stay exact instead of averaging bucket averages.
 */

/** Scope filter suffix and bound params shared by every stats statement. */
export interface StatsScopeFilter {
  sql: string;
  params: string[];
}

/** `date(time, offsetSql)` parameters for the viewer's calendar-day buckets. */
export interface TrendCalendar {
  offsetSql: string;
  params: string[];
}

type PercentileColumn = "duration_ms" | "first_token_ms" | "post_first_token_ms" | "generation_tps";

export interface PercentileSummary {
  p50: number | null;
  p95: number | null;
  samples: number;
}

export type PercentileSet = Record<PercentileColumn, PercentileSummary>;
type PercentilePair = Pick<PercentileSummary, "p50" | "p95">;
export type TrendPercentileBucket = Partial<Record<PercentileColumn, PercentilePair>>;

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

function readPartitionKey(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// One scan serves all four metrics: the filtered rows are materialized once and
// each metric ranks its own valid subset inside the same query. Before this,
// every snapshot walked the range four times per shape (summary, model,
// endpoint, trend) for the same window.
export function readRangePercentiles(
  db: DatabaseSync,
  from: string,
  to: string,
  filter: StatsScopeFilter
): PercentileSet {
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
  `).all(from, to, ...filter.params) as Array<Record<string, unknown>>;
  const set = emptyPercentileSet();
  for (const row of rows) {
    const metric = percentileMetric(row.metric);
    if (metric) set[metric] = readPercentileSummary(row);
  }
  return set;
}

const METRIC_NULL_PADDING = METRIC_COLUMN_NAMES.map(() => "NULL").join(", ");

/**
 * Range metric aggregates and latency percentiles from one materialized
 * analytics_rows scan. Used where both are needed for the same range (the
 * previous-period comparison) so the range is not read twice. The analytics_rows
 * projection already nulls invalid duration / first-token samples and computes
 * the derived post-first-token and generation-rate columns, so the same
 * PERCENTILE_VALID_SQL rules apply to its columns.
 */
export function readRangeSummary(
  db: DatabaseSync,
  from: string,
  to: string,
  filter: StatsScopeFilter
): { metricRow: Record<string, unknown>; percentiles: PercentileSet } {
  const branches = PERCENTILE_COLUMNS.map((column) => `
    SELECT '${column}' AS metric, ${column} AS value,
      ROW_NUMBER() OVER (ORDER BY ${column}) AS row_number,
      COUNT(*) OVER () AS row_count
    FROM analytics_rows WHERE ${PERCENTILE_VALID_SQL[column]}`).join(" UNION ALL ");
  const statement = db.prepare(`
    WITH analytics_rows AS MATERIALIZED (${analyticsRowsSql(filter.sql)}),
    summary AS (SELECT ${METRIC_SQL} FROM analytics_rows),
    ranked AS (${branches}),
    percentiles AS (SELECT metric, ${PERCENTILE_RANK_SQL}, MAX(row_count) AS samples FROM ranked GROUP BY metric)
    SELECT 'summary' AS kind, NULL AS metric, NULL AS p50, NULL AS p95, NULL AS samples, summary.* FROM summary
    UNION ALL SELECT 'percentile', metric, p50, p95, samples, ${METRIC_NULL_PADDING} FROM percentiles
  `);
  statement.setReadBigInts(true);
  const rows = statement.all(from, to, ...filter.params) as Array<Record<string, unknown>>;
  const set = emptyPercentileSet();
  let metricRow: Record<string, unknown> = {};
  for (const row of rows) {
    if (row.kind === "summary") {
      metricRow = row;
      continue;
    }
    const metric = percentileMetric(row.metric);
    // The statement reads bigints so the summary metrics keep the safe-integer
    // guard; percentile values are small integers, so convert them back for
    // the nullable number reader.
    if (metric) set[metric] = readPercentileSummary({
      p50: typeof row.p50 === "bigint" ? Number(row.p50) : row.p50,
      p95: typeof row.p95 === "bigint" ? Number(row.p95) : row.p95,
      samples: row.samples
    });
  }
  return { metricRow, percentiles: set };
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

export function readDimensionPercentiles(
  db: DatabaseSync,
  from: string,
  to: string,
  filter: StatsScopeFilter
): { byModel: Map<string | null, PercentileSet>; byEndpoint: Map<string | null, PercentileSet> } {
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
  `).all(from, to, ...filter.params) as Array<Record<string, unknown>>;
  const byModel = new Map<string | null, PercentileSet>();
  const byEndpoint = new Map<string | null, PercentileSet>();
  for (const row of rows) {
    const metric = percentileMetric(row.metric);
    if (!metric) continue;
    const target = row.dimension === "model" ? byModel : row.dimension === "endpoint" ? byEndpoint : null;
    if (!target) continue;
    const key = readPartitionKey(row.partition_key);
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
export function readTrendPercentiles(
  db: DatabaseSync,
  from: string,
  to: string,
  filter: StatsScopeFilter,
  calendar: TrendCalendar | null
): { hourly: Map<string, TrendPercentileBucket>; daily: Map<string, TrendPercentileBucket> } {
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
  `).all(...(calendar ? calendar.params : []), from, to, ...filter.params) as Array<Record<string, unknown>>;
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
