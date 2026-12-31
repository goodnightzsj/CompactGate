import type { ClaudeScene, LogDrilldownFilter, LogSearchRecoveryFilter, LogStatusKind, RequestResultCategory, RouteKind, StreamOutcome } from "../../shared/types.js";
import { ALL_HOSTS_FILTER } from "./log-utils.js";

export interface LogPageQuery {
  route: "all" | RouteKind;
  status: "all" | LogStatusKind;
  host: string;
  search: string;
  /** Exact effective response model; null selects the unknown-model group. */
  responseModel?: string | null;
  /** Exact upstream credential label; null selects the unlabeled group. */
  keyName?: string | null;
  /** Exact stream outcome; null selects rows without a recorded outcome. */
  outcome?: StreamOutcome | null;
  /** Exact semantic result category; null selects legacy rows without one. */
  resultCategory?: RequestResultCategory | null;
  /** Exact display endpoint (path without its query string). */
  endpoint?: string;
  /** Exact HTTP status code (100–599). */
  statusCode?: number;
  /** Exact trimmed, non-empty error summary. */
  errorSummary?: string;
  /** Minimum request duration in milliseconds (positive integer). */
  minDurationMs?: number;
  /** Exclusive maximum request duration in milliseconds (positive integer). */
  maxDurationMs?: number;
  /** Minimum first-token latency in milliseconds (positive integer). */
  minFirstTokenMs?: number;
  /** Exclusive maximum first-token latency in milliseconds (positive integer). */
  maxFirstTokenMs?: number;
  /** Minimum post-first-token latency (duration minus first token) in milliseconds. */
  minPostFirstTokenMs?: number;
  /** Exclusive maximum post-first-token latency in milliseconds. */
  maxPostFirstTokenMs?: number;
  /** Minimum generation rate in output tokens per second (positive integer). */
  minGenerationTps?: number;
  /** Exclusive maximum generation rate in output tokens per second (positive integer). */
  maxGenerationTps?: number;
  /** Search fallback filter: any record, a fallback outcome, or a trigger reason. */
  searchRecovery?: LogSearchRecoveryFilter;
  /** Exact Claude scene recorded for Claude requests. */
  scene?: ClaudeScene;
  /** Exact routing profile id; null selects rows without a recorded profile. */
  profileId?: string | null;
  drilldown?: LogDrilldownFilter;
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
