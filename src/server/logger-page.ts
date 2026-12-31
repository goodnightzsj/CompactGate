import type { DatabaseSync } from "node:sqlite";
import type { HostLogCount, ModelLogCount, RequestLogEntry, RequestLogPage } from "../shared/types.js";
import {
  buildFacetWhereClause, buildWhereClause, type LogPageOptions, LOG_EFFECTIVE_MODEL_SQL, LOG_STANDALONE_ERROR_SQL,
  normalizeLogStatus, normalizeRoute, providerCountsFromRouteCounts, readCount,
  readNullableNumber, rowToLogEntry
} from "./logger-helpers.js";
import { RECENT_LOG_FIELDS } from "./logger-schema.js";

export function readLogPage(db: DatabaseSync, options: LogPageOptions): RequestLogPage {
  db.exec("SAVEPOINT log_page");
  try {
    const page = readPageSnapshot(db, options);
    db.exec("RELEASE log_page");
    return page;
  } catch (error) {
    db.exec("ROLLBACK TO log_page; RELEASE log_page");
    throw error;
  }
}

function readPageSnapshot(db: DatabaseSync, options: LogPageOptions): RequestLogPage {
  const limit = Math.max(1, Math.floor(options.limit));
  const offset = Number.isSafeInteger(options.offset)
    ? Math.max(0, Math.floor(options.offset))
    : 0;
  const anchored = options.beforeSequence !== undefined;
  const rows = readLogRows(db, options, anchored ? limit + 1 : limit, offset);
  const logs = anchored ? rows.slice(0, limit) : rows;
  // The facet table has no response model, credential, endpoint, status code,
  // error summary, duration, first-token, post-first-token, generation-sample or
  // search-recovery column, so an exact or threshold filter must read the matching rows instead of the fast path.
  const filtered = options.search?.trim() || options.drilldown || options.responseModel !== undefined ||
    options.keyName !== undefined || options.minDurationMs !== undefined || options.maxDurationMs !== undefined ||
    options.minFirstTokenMs !== undefined || options.maxFirstTokenMs !== undefined ||
    options.minPostFirstTokenMs !== undefined || options.maxPostFirstTokenMs !== undefined ||
    options.minGenerationTps !== undefined || options.maxGenerationTps !== undefined ||
    options.outcome !== undefined || options.resultCategory !== undefined || options.endpoint !== undefined || options.statusCode !== undefined ||
    options.errorSummary !== undefined || options.searchRecovery !== undefined ||
    options.claudeScene !== undefined || options.profileId !== undefined
    ? readFilteredFacets(db, options)
    : null;
  const facets = filtered ?? readUnfilteredFacets(db, options);

  return {
    logs,
    next_before_sequence: logs.at(-1)?.sequence ?? null,
    latest_sequence: Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS sequence FROM request_logs").get()!.sequence),
    limit,
    offset,
    total: facets.total,
    all_total: facets.all_total,
    has_more: anchored ? rows.length > limit : offset + logs.length < facets.total,
    counts: facets.counts,
    provider_counts: providerCountsFromRouteCounts(facets.counts),
    status_counts: facets.status_counts,
    host_counts: facets.host_counts,
    model_counts: facets.model_counts
  };
}

function readFilteredFacets(db: DatabaseSync, options: LogPageOptions): Pick<RequestLogPage, "total" | "counts" | "status_counts" | "host_counts" | "model_counts"> & { all_total: number } {
  const baseFilters = {
    search: options.search,
    keyName: options.keyName,
    minDurationMs: options.minDurationMs,
    maxDurationMs: options.maxDurationMs,
    minFirstTokenMs: options.minFirstTokenMs,
    maxFirstTokenMs: options.maxFirstTokenMs,
    minPostFirstTokenMs: options.minPostFirstTokenMs,
    maxPostFirstTokenMs: options.maxPostFirstTokenMs,
    minGenerationTps: options.minGenerationTps,
    maxGenerationTps: options.maxGenerationTps,
    outcome: options.outcome,
    resultCategory: options.resultCategory,
    endpoint: options.endpoint,
    statusCode: options.statusCode,
    errorSummary: options.errorSummary,
    searchRecovery: options.searchRecovery,
    claudeScene: options.claudeScene,
    profileId: options.profileId
  };
  const matching = buildWhereClause({
    ...baseFilters,
    drilldown: options.drilldown,
    responseModel: options.responseModel
  });
  // The model facet keeps the other raw filters and route/status/host, but
  // drops the model filter itself so the picker can list every model in scope.
  // Without a model filter the two scopes are identical, so one materialized
  // scan serves both the row facets and the model facet.
  const sharedModelScope = options.responseModel === undefined && options.drilldown?.model === undefined;
  const modelBase = sharedModelScope
    ? matching
    : buildWhereClause({
      ...baseFilters,
      drilldown: options.drilldown ? { ...options.drilldown, model: undefined } : undefined
    });
  const total = buildFacetWhereClause(options);
  const routes = buildFacetWhereClause({ status: options.status, host: options.host });
  const statuses = buildFacetWhereClause({ route: options.route, host: options.host });
  const hosts = buildFacetWhereClause({ route: options.route, status: options.status });
  const models = buildFacetWhereClause({ route: options.route, status: options.status, host: options.host });
  // Materialize search/drilldown once; each facet still excludes its own filter.
  const matchingCte = `WITH matching AS MATERIALIZED (
      SELECT route, upstream_host, CASE WHEN ${LOG_STANDALONE_ERROR_SQL} THEN 'error' ELSE 'normal' END AS log_status${sharedModelScope
        ? `,
        (${LOG_EFFECTIVE_MODEL_SQL}) AS effective_model`
        : ""}
      FROM request_logs ${matching.sql}
    )${sharedModelScope ? "" : `, model_matching AS MATERIALIZED (
      SELECT route, upstream_host, CASE WHEN ${LOG_STANDALONE_ERROR_SQL} THEN 'error' ELSE 'normal' END AS log_status,
        (${LOG_EFFECTIVE_MODEL_SQL}) AS effective_model
      FROM request_logs ${modelBase.sql}
    )`}`;
  const modelSource = sharedModelScope ? "matching" : "model_matching";
  const params = sharedModelScope
    ? [...matching.params, ...total.params, ...routes.params, ...statuses.params, ...hosts.params, ...models.params]
    : [...matching.params, ...modelBase.params, ...total.params, ...routes.params, ...statuses.params, ...hosts.params, ...models.params];
  const rows = db.prepare(`
    ${matchingCte}
    SELECT 'total' AS dimension, '' AS value, COUNT(*) AS count, 0 AS primary_count, 0 AS compact_count, 0 AS claude_count
      FROM matching ${total.sql}
    UNION ALL SELECT 'all_total', '', COALESCE(SUM(count), 0), 0, 0, 0 FROM request_log_facets
    UNION ALL SELECT 'route', route, COUNT(*), 0, 0, 0 FROM matching ${routes.sql} GROUP BY route
    UNION ALL SELECT 'status', log_status, COUNT(*), 0, 0, 0 FROM matching ${statuses.sql} GROUP BY log_status
    UNION ALL SELECT 'host', upstream_host, COUNT(*),
      SUM(CASE WHEN route = 'primary' THEN 1 ELSE 0 END),
      SUM(CASE WHEN route = 'compact' THEN 1 ELSE 0 END),
      SUM(CASE WHEN route = 'claude' THEN 1 ELSE 0 END)
      FROM matching ${hosts.sql} GROUP BY upstream_host
    UNION ALL SELECT 'model', effective_model, COUNT(*), 0, 0, 0
      FROM ${modelSource} ${models.sql} GROUP BY effective_model
    ORDER BY dimension, count DESC, value ASC
  `).all(...params) as Array<Record<string, unknown>>;
  const result = { total: 0, all_total: 0, counts: { all: 0, primary: 0, compact: 0, claude: 0 },
    status_counts: { all: 0, normal: 0, error: 0 }, host_counts: [] as HostLogCount[],
    model_counts: [] as ModelLogCount[] };
  for (const row of rows) {
    const count = readCount(row);
    if (row.dimension === "total") result.total = count;
    else if (row.dimension === "all_total") result.all_total = count;
    else if (row.dimension === "route") {
      result.counts[normalizeRoute(row.value)] += count;
      result.counts.all += count;
    } else if (row.dimension === "status") {
      result.status_counts[normalizeLogStatus(row.value)] += count;
      result.status_counts.all += count;
    } else if (row.dimension === "host") {
      result.host_counts.push({ host: String(row.value), total: count,
        primary: readNullableNumber(row.primary_count) ?? 0, compact: readNullableNumber(row.compact_count) ?? 0,
        claude: readNullableNumber(row.claude_count) ?? 0 });
    } else if (row.dimension === "model") {
      result.model_counts.push({
        model: row.value === null || row.value === undefined ? null : String(row.value),
        total: count
      });
    }
  }
  // The compound ORDER BY cannot use expressions, so the unknown model is
  // moved behind named models here (ties keep the SQL order by name).
  result.model_counts.sort(compareModelCounts);
  return result;
}

function compareModelCounts(left: ModelLogCount, right: ModelLogCount): number {
  if (right.total !== left.total) return right.total - left.total;
  if (left.model === null || right.model === null) {
    return left.model === right.model ? 0 : left.model === null ? 1 : -1;
  }
  return left.model < right.model ? -1 : left.model > right.model ? 1 : 0;
}

export function readLogRows(db: DatabaseSync,
  options: Omit<LogPageOptions, "limit" | "offset">,
  limit: number,
  offset: number
): RequestLogEntry[] {
  const where = buildWhereClause(options);
  // The cursor restricts rows only; all facet counts still describe the full filter.
  const cursor = options.beforeSequence === undefined ? "" : `${where.sql ? "AND" : "WHERE"} id < ?`;
  return (
    db
      .prepare(
        `
          SELECT ${RECENT_LOG_FIELDS}
          FROM request_logs
          ${where.sql} ${cursor}
          ORDER BY id DESC
          LIMIT ? OFFSET ?
        `
      )
      .all(...where.params, ...(options.beforeSequence === undefined ? [] : [options.beforeSequence]), limit, offset) as Array<Record<string, unknown>>
  ).map(rowToLogEntry);
}

/**
 * Facet-table fast path for the unfiltered log page: one UNION ALL statement
 * returns the filtered total, the unfiltered all_total and the route / status /
 * host counts instead of five separate prepares and round trips.
 */
function readUnfilteredFacets(
  db: DatabaseSync,
  options: Omit<LogPageOptions, "limit" | "offset">
): Pick<RequestLogPage, "total" | "counts" | "status_counts" | "host_counts" | "model_counts"> & { all_total: number } {
  const total = buildFacetWhereClause(options);
  const routes = buildFacetWhereClause({ status: options.status, host: options.host });
  const statuses = buildFacetWhereClause({ route: options.route, host: options.host });
  const hosts = buildFacetWhereClause({ route: options.route, status: options.status });
  const models = buildWhereClause({ route: options.route, status: options.status, host: options.host });
  const rows = db.prepare(`
    SELECT 'total' AS dimension, '' AS value, COALESCE(SUM(count), 0) AS count, 0 AS primary_count, 0 AS compact_count, 0 AS claude_count
      FROM request_log_facets ${total.sql}
    UNION ALL SELECT 'all_total', '', COALESCE(SUM(count), 0), 0, 0, 0 FROM request_log_facets
    UNION ALL SELECT 'route', route, SUM(count), 0, 0, 0 FROM request_log_facets ${routes.sql} GROUP BY route
    UNION ALL SELECT 'status', log_status, SUM(count), 0, 0, 0 FROM request_log_facets ${statuses.sql} GROUP BY log_status
    UNION ALL SELECT 'host', upstream_host, SUM(count),
      SUM(CASE WHEN route = 'primary' THEN count ELSE 0 END),
      SUM(CASE WHEN route = 'compact' THEN count ELSE 0 END),
      SUM(CASE WHEN route = 'claude' THEN count ELSE 0 END)
      FROM request_log_facets ${hosts.sql} GROUP BY upstream_host
    UNION ALL SELECT 'model', (${LOG_EFFECTIVE_MODEL_SQL}), COUNT(*), 0, 0, 0
      FROM request_logs ${models.sql} GROUP BY 2
  `).all(...total.params, ...routes.params, ...statuses.params, ...hosts.params, ...models.params) as Array<Record<string, unknown>>;
  const result = {
    all_total: 0,
    total: 0,
    counts: { all: 0, primary: 0, compact: 0, claude: 0 },
    status_counts: { all: 0, normal: 0, error: 0 },
    host_counts: [] as HostLogCount[],
    model_counts: [] as ModelLogCount[]
  };
  for (const row of rows) {
    const count = readCount(row);
    if (row.dimension === "total") result.total = count;
    else if (row.dimension === "all_total") result.all_total = count;
    else if (row.dimension === "route") {
      // Accumulated, not assigned: `normalizeRoute` folds an unrecognised route
      // into `primary`, so two facet rows can land in the same bucket.
      result.counts[normalizeRoute(row.value)] += count;
      result.counts.all += count;
    } else if (row.dimension === "status") {
      result.status_counts[normalizeLogStatus(row.value)] += count;
      result.status_counts.all += count;
    } else if (row.dimension === "host") {
      result.host_counts.push({
        host: String(row.value),
        total: count,
        primary: readNullableNumber(row.primary_count) ?? 0,
        compact: readNullableNumber(row.compact_count) ?? 0,
        claude: readNullableNumber(row.claude_count) ?? 0
      });
    } else if (row.dimension === "model") {
      result.model_counts.push({
        model: row.value === null || row.value === undefined ? null : String(row.value),
        total: count
      });
    }
  }
  // Match the old SQL ordering: hosts by total desc then name, models by total
  // desc then named models before the unknown group then name (SQLite BINARY).
  result.host_counts.sort((left, right) =>
    right.total - left.total || (left.host < right.host ? -1 : left.host > right.host ? 1 : 0));
  result.model_counts.sort(compareModelCounts);
  return result;
}

export function readFacetTotal(db: DatabaseSync, options: Omit<LogPageOptions, "limit" | "offset">): number {
  const raw = Boolean(options.search || options.drilldown);
  const where = raw
    ? buildWhereClause(options)
    : buildFacetWhereClause(options);
  return readCount(
    db
      .prepare(
        `SELECT ${raw ? "COUNT(*)" : "COALESCE(SUM(count), 0)"} AS count FROM ${raw ? "request_logs" : "request_log_facets"} ${where.sql}`
      )
      .get(...where.params)
  );
}
