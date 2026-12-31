import { ALL_HOSTS_FILTER, type LogFilterCriteria } from "./log-utils.js";

export interface LogPageQuery extends LogFilterCriteria {
  limit: number;
}

/** Filters are retained preferences, not the scope of every Studio page. */
export function logQueryForView(filters: LogPageQuery, filterLogs: boolean): LogPageQuery {
  return filterLogs ? filters : { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", limit: filters.limit };
}

export function isUnfilteredQuery(query: LogPageQuery): boolean {
  return query.route === "all" && query.status === "all" &&
    query.host === ALL_HOSTS_FILTER && query.search === "" &&
    query.responseModel === undefined && query.keyName === undefined && query.outcome === undefined &&
    query.resultCategory === undefined &&
    query.endpoint === undefined && query.statusCode === undefined && query.errorSummary === undefined &&
    query.minDurationMs === undefined && query.maxDurationMs === undefined &&
    query.minFirstTokenMs === undefined && query.maxFirstTokenMs === undefined &&
    query.minPostFirstTokenMs === undefined && query.maxPostFirstTokenMs === undefined &&
    query.minGenerationTps === undefined && query.maxGenerationTps === undefined &&
    query.searchRecovery === undefined && query.scene === undefined &&
    query.profileId === undefined && !query.drilldown;
}

export function logPageQueryKey(query: LogPageQuery): string {
  return JSON.stringify([query.route, query.status, query.host, query.search, query.limit,
    query.responseModel === undefined ? [] : [query.responseModel],
    query.keyName === undefined ? [] : [query.keyName],
    query.outcome === undefined ? [] : [query.outcome],
    query.resultCategory === undefined ? [] : [query.resultCategory],
    query.endpoint === undefined ? [] : [query.endpoint],
    query.statusCode === undefined ? [] : [query.statusCode],
    query.errorSummary === undefined ? [] : [query.errorSummary],
    query.minDurationMs === undefined ? [] : [query.minDurationMs],
    query.maxDurationMs === undefined ? [] : [query.maxDurationMs],
    query.minFirstTokenMs === undefined ? [] : [query.minFirstTokenMs],
    query.maxFirstTokenMs === undefined ? [] : [query.maxFirstTokenMs],
    query.minPostFirstTokenMs === undefined ? [] : [query.minPostFirstTokenMs],
    query.maxPostFirstTokenMs === undefined ? [] : [query.maxPostFirstTokenMs],
    query.minGenerationTps === undefined ? [] : [query.minGenerationTps],
    query.maxGenerationTps === undefined ? [] : [query.maxGenerationTps],
    query.searchRecovery === undefined ? [] : [query.searchRecovery],
    query.scene === undefined ? [] : [query.scene],
    query.profileId === undefined ? [] : [query.profileId],
    query.drilldown?.from, query.drilldown?.to, query.drilldown?.calendar_tz,
    query.drilldown?.model === undefined ? [] : [query.drilldown.model]]);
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
