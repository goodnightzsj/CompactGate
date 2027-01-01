import type { DatabaseSync } from "node:sqlite";
import { DAY_MS } from "../shared/log-range.js";
import { isStreamOutcome } from "../shared/stream-outcome.js";
import { isRequestResultCategory } from "../shared/result-category.js";
import { isClaudeScene } from "../shared/claude-scheduling.js";
import {
  isWebSearchRecoveryOutcome,
  isWebSearchRecoveryReason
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
  normalizeRoute,
  readNumber
} from "./logger-helpers.js";
import {
  DURATION_BUCKETS,
  GENERATION_TPS_BUCKETS,
  RETAINED_RANGE_SQL,
  modelOptionsSql,
  overviewWindowsSql,
  searchRecoverySql,
  statsSnapshotSql,
  summaryMetricSql,
  type SlowestKind
} from "./logger-analytics-sql.js";
import {
  readRangePercentiles,
  readSnapshotPercentiles,
  type PercentileSet,
  type PercentileSummary
} from "./logger-analytics-percentiles.js";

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
  const retained = db.prepare(RETAINED_RANGE_SQL).get() as Record<string, unknown>;

  // One ephemeral projection per query, not a cache shared across snapshots.
  const statement = db.prepare(statsSnapshotSql(
    filter.sql,
    calendar?.offsetSql ?? null,
    options.view,
    options.model === undefined
  ));
  statement.setReadBigInts(true);
  const rows = statement.all(options.from, options.to, ...filter.params, ...(calendar ? calendar.params : [])) as Array<Record<string, unknown>>;
  const trend = rows.filter(row => row.dimension === "trend");
  const routes = rows.filter(row => row.dimension === "route");
  const hosts = rows.filter(row => row.dimension === "host");
  const modelRows = rows.filter(row => row.dimension === "model");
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
  const snapshotPercentiles = readSnapshotPercentiles(db, options.from, options.to, filter, calendar, options.view !== "usage");
  const trendPercentiles = (key: string, bucket: "hourly" | "daily"): LogTrendPercentiles =>
    readPercentileFields(snapshotPercentiles[bucket].get(key));

  // The model picker keeps every model in the current scope so switching
  // models never requires clearing the filter first; only the model filter
  // itself is dropped from this lightweight aggregate. Without a model filter
  // the snapshot's model branch already returns every model group ordered by
  // requests, so the picker list is derived from those rows (and the first 12
  // stay by_model); with a model filter the branch is capped at 12 and the
  // picker runs its own lightweight aggregate without the model condition.
  const modelOptions = options.model === undefined
    ? modelRows.map(row => ({ model: readString(row.key1), requests: readNumber(row.requests) }))
    : (() => {
      const modelOptionFilter = statsScopeFilter({
        route: options.route,
        scene: options.scene,
        profile_id: options.profile_id,
        status: options.status
      });
      return (db.prepare(modelOptionsSql(modelOptionFilter.sql))
        .all(options.from, options.to, ...modelOptionFilter.params) as Array<Record<string, unknown>>)
        .map(row => ({ model: readString(row.model), requests: readNumber(row.requests) }));
    })();
  modelOptions.sort(compareModelOptions);
  // The model branch is ordered by requests DESC, key1 (SQLite NULL-first ties)
  // and capped at 12 unless the picker list above rides the same rows.
  const models = modelRows.slice(0, 12);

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
      ...readUsageRow(row),
      average_first_token_ms: readFiniteNumber(row.average_first_token_ms),
      average_post_first_token_ms: readFiniteNumber(row.average_post_first_token_ms),
      average_generation_tps: readFiniteNumber(row.average_generation_tps)
    })),
    model_options: modelOptions,
    by_endpoint: endpoints.map(endpointBase),
    by_profile: profiles.map((row) => ({
      profile_id: readString(row.key1),
      profile_name: readString(row.key2),
      ...readUsageRow(row),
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
  const { byModel: modelPercentiles, byEndpoint: endpointPercentiles } = snapshotPercentiles;
  const slowest = readSlowestLists(rows);
  return {
    ...common,
    by_model: common.by_model.map((row) => {
      const percentiles = modelPercentiles.get(row.model);
      return {
        ...row,
        ...readPercentileFields(percentiles),
        duration_samples: percentiles?.duration_ms.samples ?? 0,
        first_token_samples: percentiles?.first_token_ms.samples ?? 0,
        post_first_token_samples: percentiles?.post_first_token_ms.samples ?? 0,
        generation_samples: percentiles?.generation_tps.samples ?? 0
      };
    }),
    by_endpoint: endpoints.map((row) => {
      const percentiles = endpointPercentiles.get(readString(row.key1));
      return {
        ...endpointBase(row),
        ...readPercentilePairFields(percentiles),
        duration_samples: percentiles?.duration_ms.samples ?? 0,
        first_token_samples: percentiles?.first_token_ms.samples ?? 0,
        post_first_token_samples: percentiles?.post_first_token_ms.samples ?? 0
      };
    }),
    range: options,
    summary: readSummary(db, options, summaryMetric, snapshotPercentiles.range),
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
 * while recomputing these windows against the current clock. The retained
 * window only depends on the scope, so callers that cache across clock ticks
 * pass their own aggregate instead of rescanning the whole table.
 */
export function readLogStatsOverview(
  db: DatabaseSync,
  options: LogStatsOptions,
  generatedAt: string = new Date().toISOString(),
  retained?: LogStatsMetric
): NonNullable<LogStatsSnapshot["overview"]> {
  return readOverview(db, options.to, generatedAt, options.calendar_tz, options, retained);
}

const RETAINED_RANGE_FROM = "0000-01-01T00:00:00.000Z";
const RETAINED_RANGE_TO = "9999-12-31T23:59:59.999Z";

/** Whole retained-range metric aggregate for the overview's retained window;
 * it depends only on the scope fields, not on the selected range or clock. */
export function readOverviewRetained(db: DatabaseSync, scope: StatsScopeInput): LogStatsMetric {
  const filter = statsScopeFilter(scope);
  const statement = db.prepare(summaryMetricSql(filter.sql));
  statement.setReadBigInts(true);
  return readMetric(
    statement.get(RETAINED_RANGE_FROM, RETAINED_RANGE_TO, ...filter.params) as Record<string, unknown>
  );
}

function readOverview(
  db: DatabaseSync,
  to: string,
  generatedAt: string,
  timeZone: string | undefined,
  scope: StatsScopeInput,
  retained?: LogStatsMetric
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
  const oneMinuteFrom = new Date(generatedAtMs - 60_000).toISOString();
  const fiveMinutesFrom = new Date(generatedAtMs - 5 * 60_000).toISOString();
  const todayFrom = today.toISOString();
  // The retained window covers the whole table, so it runs as a streaming
  // single-row aggregate instead of materializing every retained row for the
  // three recent windows. The windows materialize only the rows they can read:
  // the rolling windows ignore `to` and look back from `generatedAt`, while
  // `today` ends at `to`, so the bounded range spans both.
  const retainedSummary = retained ?? readOverviewRetained(db, scope);
  const windowFrom = fiveMinutesFrom < todayFrom ? fiveMinutesFrom : todayFrom;
  const windowTo = generatedAt > to ? generatedAt : to;
  const windowsStatement = db.prepare(overviewWindowsSql(filter.sql));
  windowsStatement.setReadBigInts(true);
  const rows = windowsStatement.all(
    windowFrom,
    windowTo,
    ...filter.params,
    oneMinuteFrom,
    generatedAt,
    fiveMinutesFrom,
    generatedAt,
    todayFrom,
    to
  ) as Array<Record<string, unknown>>;
  const metric = (dimension: string) => readMetric(rows.find(row => row.dimension === dimension) ?? {});
  return {
    recent: {
      one_minute: metric("one_minute"),
      five_minutes: readSummary(db, {
        from: fiveMinutesFrom,
        to: generatedAt,
        ...scopeOptions(scope)
      }, metric("five_minutes"))
    },
    today: {
      from: todayFrom,
      to,
      summary: metric("today")
    },
    retained: {
      summary: retainedSummary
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
    summary: readSummary(db, {
      ...range,
      ...scopeOptions(options)
    })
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

function readSummary(
  db: DatabaseSync,
  options: LogStatsOptions,
  metric?: LogStatsMetric,
  percentiles?: PercentileSet
): LogStatsSummary {
  const filter = statsScopeFilter(options);
  // The snapshot passes the percentiles its range scan already computed; the
  // previous-period comparison and the five-minute overview read their own
  // range percentiles from a range-only scan, and a missing metric aggregate
  // from its own scan.
  const resolved = percentiles
    ?? readRangePercentiles(db, options.from, options.to, filter);
  return {
    ...readUsageSummary(db, options, metric ?? readSummaryMetric(db, options.from, options.to, filter)),
    duration_p50_ms: resolved.duration_ms.p50,
    duration_p95_ms: resolved.duration_ms.p95,
    first_token_p50_ms: resolved.first_token_ms.p50,
    first_token_p95_ms: resolved.first_token_ms.p95,
    post_first_token_p50_ms: resolved.post_first_token_ms.p50,
    post_first_token_p95_ms: resolved.post_first_token_ms.p95,
    generation_p50_tps: resolved.generation_tps.p50,
    generation_p95_tps: resolved.generation_tps.p95,
    duration_samples: resolved.duration_ms.samples,
    first_token_samples: resolved.first_token_ms.samples,
    post_first_token_samples: resolved.post_first_token_ms.samples,
    generation_samples: resolved.generation_tps.samples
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
  const statement = db.prepare(summaryMetricSql(filter.sql));
  statement.setReadBigInts(true);
  const row = statement.get(from, to, ...filter.params) as Record<string, unknown>;
  return readMetric(row);
}

/** Aggregates the rows built by `searchRecoverySql` into the snapshot shape. */
function readSearchRecoveryStats(db: DatabaseSync, options: LogStatsOptions, filter: StatsScopeFilter): LogSearchRecoveryStats {
  const statement = db.prepare(searchRecoverySql(filter.sql));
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

/** Mirrors `ORDER BY requests DESC, model IS NULL, model ASC` (BINARY names). */
function compareModelOptions(
  left: { model: string | null; requests: number },
  right: { model: string | null; requests: number }
): number {
  if (right.requests !== left.requests) return right.requests - left.requests;
  if (left.model === null || right.model === null) {
    return left.model === right.model ? 0 : left.model === null ? 1 : -1;
  }
  return left.model < right.model ? -1 : left.model > right.model ? 1 : 0;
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

function readFiniteNumber(value: unknown): number | null {
  // AVG aggregates arrive as REAL numbers, while integer columns read with
  // setReadBigInts(true) (such as the slowest branches' row fields) arrive as
  // bigint; both normalize to a finite non-negative number.
  if (typeof value === "bigint") value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Usage aggregates shared by `by_model` and `by_profile` rows (both carry no `normal_requests`). */
function readUsageRow(row: Record<string, unknown>) {
  return {
    requests: readNumber(row.requests),
    error_requests: readNumber(row.error_requests),
    usage_observed_requests: readNumber(row.usage_observed_requests),
    input_tokens: readNumber(row.input_tokens),
    output_tokens: readNumber(row.output_tokens),
    cache_read_tokens: readNumber(row.cache_read_tokens),
    cache_creation_tokens: readNumber(row.cache_creation_tokens),
    reasoning_tokens: readNumber(row.reasoning_tokens),
    total_tokens: readNumber(row.total_tokens),
    average_duration_ms: readFiniteNumber(row.average_duration_ms)
  };
}

type PercentileLookup = Partial<Record<keyof PercentileSet, Pick<PercentileSummary, "p50" | "p95">>>;

/** Latency P50/P95 fields for models and endpoints (the two lists without generation samples). */
function readPercentilePairFields(percentiles: PercentileLookup | undefined) {
  const duration = percentiles?.duration_ms;
  const firstToken = percentiles?.first_token_ms;
  const postFirstToken = percentiles?.post_first_token_ms;
  return {
    duration_p50_ms: duration?.p50 ?? null,
    duration_p95_ms: duration?.p95 ?? null,
    first_token_p50_ms: firstToken?.p50 ?? null,
    first_token_p95_ms: firstToken?.p95 ?? null,
    post_first_token_p50_ms: postFirstToken?.p50 ?? null,
    post_first_token_p95_ms: postFirstToken?.p95 ?? null
  };
}

/** Full P50/P95 set including generation rate, used by trend buckets and model rows. */
function readPercentileFields(percentiles: PercentileLookup | undefined) {
  const generation = percentiles?.generation_tps;
  return {
    ...readPercentilePairFields(percentiles),
    generation_p50_tps: generation?.p50 ?? null,
    generation_p95_tps: generation?.p95 ?? null
  };
}

function readBucketCounts(rows: Array<Record<string, unknown>>, bucketCount: number) {
  return Array.from({ length: bucketCount }, (_, index) => {
    const row = rows.find(candidate => candidate.key1 === String(index));
    return {
      requests: row ? readNumber(row.requests) : 0,
      error_requests: row ? readNumber(row.error_requests) : 0
    };
  });
}

function readHistogram(rows: Array<Record<string, unknown>>): LogDurationBucket[] {
  const counts = readBucketCounts(rows, DURATION_BUCKETS.length);
  return DURATION_BUCKETS.map((bucket, index) => ({
    min_ms: bucket.min_ms,
    max_ms: bucket.max_ms,
    ...counts[index]
  }));
}

function readSpeedHistogram(rows: Array<Record<string, unknown>>): LogSpeedBucket[] {
  const counts = readBucketCounts(rows, GENERATION_TPS_BUCKETS.length);
  return GENERATION_TPS_BUCKETS.map((bucket, index) => ({
    min_tps: bucket.min_tps,
    max_tps: bucket.max_tps,
    ...counts[index]
  }));
}

type SlowestRequest = LogStatsSnapshot["slowest_requests"][number];
type SlowestGenerationRequest = LogStatsSnapshot["slowest_generation_requests"][number];

// Snapshot dimensions of the four slowest branches (see slowestBranchesSql).
const SLOWEST_DIMENSIONS: Record<string, SlowestKind> = {
  slowest_duration: "duration",
  slowest_first_token: "first_token",
  slowest_post_first_token: "post_first_token",
  slowest_generation: "generation"
};

/** Builds the four slowest lists from the snapshot's `slowest_*` rows. Each
 * branch packs its row into the union's key columns (key1 request_id, key2
 * time, key3 route, key4 endpoint, key5 response_model) and metric positions
 * (requests position, normal_requests status, error_requests is_error,
 * usage_observed_requests duration_ms, input_tokens first_token_ms,
 * output_tokens generation_tps). */
function readSlowestLists(rows: Array<Record<string, unknown>>): {
  duration: SlowestRequest[];
  first_token: SlowestRequest[];
  post_first_token: SlowestRequest[];
  generation: SlowestGenerationRequest[];
} {
  const lists = {
    duration: [] as SlowestRequest[],
    first_token: [] as SlowestRequest[],
    post_first_token: [] as SlowestRequest[],
    generation: [] as SlowestGenerationRequest[]
  };
  const ranked = rows
    .map((row) => ({
      row,
      kind: typeof row.dimension === "string" && Object.hasOwn(SLOWEST_DIMENSIONS, row.dimension)
        ? SLOWEST_DIMENSIONS[row.dimension]
        : null,
      position: readNumber(row.requests)
    }))
    .filter((entry): entry is { row: Record<string, unknown>; kind: SlowestKind; position: number } => entry.kind !== null)
    .sort((left, right) => left.position - right.position);
  for (const { row, kind } of ranked) {
    if (kind === "generation") {
      lists.generation.push({ ...readSlowestRow(row), generation_tps: readFiniteNumber(row.output_tokens) ?? 0 });
    } else {
      lists[kind].push(readSlowestRow(row));
    }
  }
  return lists;
}

function readSlowestRow(row: Record<string, unknown>): LogStatsSnapshot["slowest_requests"][number] {
  return {
    request_id: String(row.key1),
    time: String(row.key2),
    status: readNumber(row.normal_requests),
    route: normalizeRoute(row.key3),
    endpoint: readString(row.key4) ?? "未知端点",
    response_model: readString(row.key5),
    duration_ms: readFiniteNumber(row.usage_observed_requests) ?? 0,
    first_token_ms: readFiniteNumber(row.input_tokens),
    is_error: readNumber(row.error_requests) === 1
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
