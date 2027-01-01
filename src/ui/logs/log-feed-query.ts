import { ALL_HOSTS_FILTER, type LogFilterCriteria } from "./log-utils.js";

export interface LogPageQuery extends LogFilterCriteria {
  limit: number;
}

/** Filters are retained preferences, not the scope of every Studio page. */
export function logQueryForView(filters: LogPageQuery, filterLogs: boolean): LogPageQuery {
  return filterLogs ? filters : { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", limit: filters.limit };
}

// Every optional filter beyond the four base fields, in the order the query
// key encodes them: adding a criterion here covers both the unfiltered check
// and the cache/request identity key.
const OPTIONAL_FILTER_KEYS = [
  "responseModel", "keyName", "outcome", "resultCategory", "endpoint", "statusCode",
  "errorSummary", "minDurationMs", "maxDurationMs", "minFirstTokenMs", "maxFirstTokenMs",
  "minPostFirstTokenMs", "maxPostFirstTokenMs", "minGenerationTps", "maxGenerationTps",
  "searchRecovery", "scene", "profileId"
] as const satisfies readonly (keyof LogFilterCriteria)[];

/** Any active filter, using the toolbar's trimmed-search rule (whitespace is not a search). */
export function hasActiveLogFilters(filters: LogFilterCriteria): boolean {
  return filters.route !== "all" || filters.status !== "all" ||
    filters.host !== ALL_HOSTS_FILTER || filters.search.trim().length > 0 ||
    Boolean(filters.drilldown) || OPTIONAL_FILTER_KEYS.some((key) => filters[key] !== undefined);
}

export function isUnfilteredQuery(query: LogPageQuery): boolean {
  return query.route === "all" && query.status === "all" &&
    query.host === ALL_HOSTS_FILTER && query.search === "" &&
    !query.drilldown && OPTIONAL_FILTER_KEYS.every((key) => query[key] === undefined);
}

export function logPageQueryKey(query: LogPageQuery): string {
  return JSON.stringify([
    query.route, query.status, query.host, query.search, query.limit,
    ...OPTIONAL_FILTER_KEYS.map((key) => query[key] === undefined ? [] : [query[key]]),
    query.drilldown?.from, query.drilldown?.to, query.drilldown?.calendar_tz,
    query.drilldown?.model === undefined ? [] : [query.drilldown.model]
  ]);
}

export function isCurrentLogRequest(
  requestGeneration: number,
  currentGeneration: number,
  requestId?: number,
  currentRequestId?: number
): boolean {
  return requestGeneration === currentGeneration &&
    (requestId === undefined || requestId === currentRequestId);
}

export function isCurrentLogPageRequest(
  requestGeneration: number,
  currentGeneration: number,
  requestQuery: LogPageQuery,
  currentQuery: LogPageQuery,
  requestId?: number,
  currentRequestId?: number
): boolean {
  return isCurrentLogRequest(
    requestGeneration,
    currentGeneration,
    requestId,
    currentRequestId
  ) && logPageQueryKey(requestQuery) === logPageQueryKey(currentQuery);
}
