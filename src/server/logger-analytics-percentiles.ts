import type { DatabaseSync } from "node:sqlite";
import {
  LOG_DISPLAY_ENDPOINT_SQL,
  LOG_EFFECTIVE_MODEL_SQL,
  LOG_GENERATION_TPS_SQL,
  LOG_POST_FIRST_TOKEN_MS_SQL
} from "./logger-helpers.js";

/**
 * Latency percentile engine shared by every stats snapshot shape. One scan
 * reads the same closed set of four columns (the two stored samples plus the
 * derived post-first-token tail and generation rate) and every partition ranks
 * with the same formula, so a partition's P50/P95 matches the range percentiles
 * when it is the only partition and trend buckets stay exact instead of
 * averaging bucket averages. Ranking runs in JS over the scanned values because
 * SQLite has no percentile aggregate: a window ROW_NUMBER per metric and
 * partition sorts the range once per shape, while JS sorting the scanned arrays
 * reuses the single scan for range, trend and dimension partitions at once.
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

/** Every percentile shape a stats snapshot reads from one range scan. */
export interface SnapshotPercentiles {
  range: PercentileSet;
  hourly: Map<string, TrendPercentileBucket>;
  daily: Map<string, TrendPercentileBucket>;
  byModel: Map<string | null, PercentileSet>;
  byEndpoint: Map<string | null, PercentileSet>;
}

// The scan selects the four sample columns in this order, so a bucket is a
// tuple of four sample lists indexed like this list.
const PERCENTILE_COLUMNS: readonly PercentileColumn[] = [
  "duration_ms",
  "first_token_ms",
  "post_first_token_ms",
  "generation_tps"
];

// Stored samples are valid only when they are non-negative numbers; the two
// derived columns already read as NULL unless their shared expressions are valid.
const VALID_DURATION_SQL = "typeof(duration_ms) IN ('integer', 'real') AND duration_ms >= 0";
const VALID_FIRST_TOKEN_SQL = "typeof(first_token_ms) IN ('integer', 'real') AND first_token_ms >= 0";

type MetricSamples = [number[], number[], number[], number[]];

function emptyMetricSamples(): MetricSamples {
  return [[], [], [], []];
}

function emptyPercentileSet(): PercentileSet {
  return {
    duration_ms: { p50: null, p95: null, samples: 0 },
    first_token_ms: { p50: null, p95: null, samples: 0 },
    post_first_token_ms: { p50: null, p95: null, samples: 0 },
    generation_tps: { p50: null, p95: null, samples: 0 }
  };
}

// Same rank formula the SQL window engine used: the one-based position
// CAST(samples * p + 0.999999 AS INTEGER) in ascending order, which is
// ceil(samples * p) for the two fixed fractions. The native typed-array sort
// orders the scanned numbers without a comparator call per comparison.
function percentilePair(values: number[]): PercentilePair | null {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const at = (fraction: number) => sorted[Math.floor(sorted.length * fraction + 0.999999) - 1];
  return { p50: at(0.5), p95: at(0.95) };
}

function percentileSet(samples: MetricSamples): PercentileSet {
  const set = emptyPercentileSet();
  for (let index = 0; index < PERCENTILE_COLUMNS.length; index++) {
    const pair = percentilePair(samples[index]);
    if (pair) set[PERCENTILE_COLUMNS[index]] = { ...pair, samples: samples[index].length };
  }
  return set;
}

function trendBuckets(samples: Map<string, MetricSamples>): Map<string, TrendPercentileBucket> {
  const buckets = new Map<string, TrendPercentileBucket>();
  for (const [key, metricSamples] of samples) {
    const bucket: TrendPercentileBucket = {};
    for (let index = 0; index < PERCENTILE_COLUMNS.length; index++) {
      const pair = percentilePair(metricSamples[index]);
      if (pair) bucket[PERCENTILE_COLUMNS[index]] = pair;
    }
    buckets.set(key, bucket);
  }
  return buckets;
}

function partitionSets(samples: Map<string | null, MetricSamples>): Map<string | null, PercentileSet> {
  const sets = new Map<string | null, PercentileSet>();
  for (const [key, metricSamples] of samples) sets.set(key, percentileSet(metricSamples));
  return sets;
}

function partitionKey(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function metricBucket<K>(buckets: Map<K, MetricSamples>, key: K): MetricSamples {
  let samples = buckets.get(key);
  if (!samples) {
    samples = emptyMetricSamples();
    buckets.set(key, samples);
  }
  return samples;
}

// The four sample columns in PERCENTILE_COLUMNS order, shared by the full
// snapshot scan and the range-only scan.
const SAMPLE_COLUMNS_SQL = `
      CASE WHEN ${VALID_DURATION_SQL} THEN duration_ms END AS duration_ms,
      CASE WHEN ${VALID_FIRST_TOKEN_SQL} THEN first_token_ms END AS first_token_ms,
      ${LOG_POST_FIRST_TOKEN_MS_SQL} AS post_first_token_ms,
      ${LOG_GENERATION_TPS_SQL} AS generation_tps`;

function percentileScanSql(filterSql: string, calendarOffsetSql: string | null, includeDimensions: boolean): string {
  const dimensionColumns = includeDimensions
    ? `\n      (${LOG_EFFECTIVE_MODEL_SQL}) AS model_key, (${LOG_DISPLAY_ENDPOINT_SQL}) AS endpoint_key,`
    : "";
  return `
    SELECT
      substr(time, 1, 13) AS hour,
      ${calendarOffsetSql ? `date(time, ${calendarOffsetSql})` : "NULL"} AS day,${dimensionColumns}${SAMPLE_COLUMNS_SQL}
    FROM request_logs
    WHERE time >= ? AND time < ?${filterSql}
  `;
}

function percentileRangeSql(filterSql: string): string {
  return `
    SELECT${SAMPLE_COLUMNS_SQL}
    FROM request_logs
    WHERE time >= ? AND time < ?${filterSql}
  `;
}

/** Range percentiles only (previous-period and five-minute summaries): scans
 * just the four sample columns without the hour column or partition buckets. */
export function readRangePercentiles(
  db: DatabaseSync,
  from: string,
  to: string,
  filter: StatsScopeFilter
): PercentileSet {
  const statement = db.prepare(percentileRangeSql(filter.sql));
  statement.setReturnArrays(true);
  const rows = statement.all(from, to, ...filter.params) as unknown as unknown[][];
  const samples = emptyMetricSamples();
  for (const row of rows) {
    for (let index = 0; index < PERCENTILE_COLUMNS.length; index++) {
      const value = row[index];
      if (typeof value === "number") samples[index].push(value);
    }
  }
  return percentileSet(samples);
}

export function readSnapshotPercentiles(
  db: DatabaseSync,
  from: string,
  to: string,
  filter: StatsScopeFilter,
  calendar: TrendCalendar | null,
  includeDimensions = true
): SnapshotPercentiles {
  // calendar.offsetSql placeholders appear in the SELECT list before the WHERE
  // placeholders, so its params are bound first; the scope filter binds after
  // the range placeholders.
  const statement = db.prepare(percentileScanSql(filter.sql, calendar?.offsetSql ?? null, includeDimensions));
  // This scan returns one row per matching log; array rows (Node 22.16+) skip
  // constructing a named object for every row, and the partition buckets are
  // looked up once per row instead of once per sample column.
  statement.setReturnArrays(true);
  const rows = statement.all(
    ...(calendar ? calendar.params : []), from, to, ...filter.params
  ) as unknown as unknown[][];
  const range = emptyMetricSamples();
  const hourly = new Map<string, MetricSamples>();
  const daily = new Map<string, MetricSamples>();
  const byModel = new Map<string | null, MetricSamples>();
  const byEndpoint = new Map<string | null, MetricSamples>();
  const hourKeys = new Map<string, string>();
  const sampleStart = includeDimensions ? 4 : 2;
  for (const row of rows) {
    const rawHour = String(row[0]);
    let hourKey = hourKeys.get(rawHour);
    if (hourKey === undefined) {
      hourKey = `${rawHour}:00:00.000Z`;
      hourKeys.set(rawHour, hourKey);
    }
    const dayKey = calendar ? String(row[1]) : null;
    const modelKey = includeDimensions ? partitionKey(row[2]) : null;
    const endpointKey = includeDimensions ? partitionKey(row[3]) : null;
    let hourSamples: MetricSamples | null = null;
    let daySamples: MetricSamples | null = null;
    let modelSamples: MetricSamples | null = null;
    let endpointSamples: MetricSamples | null = null;
    for (let index = 0; index < PERCENTILE_COLUMNS.length; index++) {
      const value = row[sampleStart + index];
      if (typeof value !== "number") continue;
      range[index].push(value);
      if (hourSamples === null) hourSamples = metricBucket(hourly, hourKey);
      hourSamples[index].push(value);
      if (dayKey !== null) {
        if (daySamples === null) daySamples = metricBucket(daily, dayKey);
        daySamples[index].push(value);
      }
      if (includeDimensions) {
        if (modelSamples === null) modelSamples = metricBucket(byModel, modelKey);
        modelSamples[index].push(value);
        if (endpointSamples === null) endpointSamples = metricBucket(byEndpoint, endpointKey);
        endpointSamples[index].push(value);
      }
    }
  }
  return {
    range: percentileSet(range),
    hourly: trendBuckets(hourly),
    daily: trendBuckets(daily),
    byModel: partitionSets(byModel),
    byEndpoint: partitionSets(byEndpoint)
  };
}
