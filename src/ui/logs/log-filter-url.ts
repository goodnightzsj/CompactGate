import type { ClaudeScene, LogDrilldownFilter, LogSearchRecoveryFilter, LogStatusKind, RequestResultCategory, RouteKind, StreamOutcome } from "../../shared/types.js";
import { isClaudeScene } from "../../shared/claude-scheduling.js";
import { isStreamOutcome } from "../../shared/stream-outcome.js";
import { isRequestResultCategory } from "../../shared/result-category.js";
import { isLogSearchRecoveryFilter } from "../../shared/web-search-recovery.js";
import { ALL_HOSTS_FILTER } from "./log-utils.js";

/** Log page filter state as carried in the location hash (`#logs?…`). */
export interface LogFilterState {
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
}

const DEFAULT_FILTERS: LogFilterState = {
  route: "all",
  status: "all",
  host: ALL_HOSTS_FILTER,
  search: ""
};

function isRouteKind(value: string | null): value is RouteKind {
  return value === "primary" || value === "compact" || value === "claude";
}

function isLogStatusKind(value: string | null): value is LogStatusKind {
  return value === "normal" || value === "error";
}

function hashQuery(hash: string): URLSearchParams | null {
  const start = hash.indexOf("?");
  return start < 0 ? null : new URLSearchParams(hash.slice(start + 1));
}

/** Reads the filter query out of a hash such as `#logs?route=claude&q=timeout`. */
export function readLogFiltersFromHash(hash: string): LogFilterState {
  const params = hashQuery(hash);
  if (!params) return { ...DEFAULT_FILTERS };
  const state: LogFilterState = { ...DEFAULT_FILTERS };
  const route = params.get("route");
  if (isRouteKind(route)) state.route = route;
  const status = params.get("status");
  if (isLogStatusKind(status)) state.status = status;
  const host = params.get("host");
  if (host && host !== ALL_HOSTS_FILTER) state.host = host;
  const search = params.get("q");
  if (search) state.search = search;
  if (params.has("response_model")) {
    const responseModel = params.get("response_model") ?? "";
    state.responseModel = responseModel === "" ? null : responseModel;
  }
  if (params.has("key_name")) {
    const keyName = params.get("key_name") ?? "";
    state.keyName = keyName === "" ? null : keyName;
  }
  if (params.has("profile_id")) {
    const profileId = params.get("profile_id") ?? "";
    state.profileId = profileId === "" ? null : profileId;
  }
  if (params.has("outcome")) {
    const outcome = params.get("outcome") ?? "";
    if (outcome === "") state.outcome = null;
    else if (isStreamOutcome(outcome)) state.outcome = outcome;
  }
  if (params.has("result_category")) {
    const resultCategory = params.get("result_category") ?? "";
    if (resultCategory === "") state.resultCategory = null;
    else if (isRequestResultCategory(resultCategory)) state.resultCategory = resultCategory;
  }
  const endpoint = params.get("endpoint");
  if (endpoint) state.endpoint = endpoint;
  const statusCode = params.get("status_code");
  if (statusCode && /^\d+$/.test(statusCode)) {
    const parsed = Number(statusCode);
    if (Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 599) state.statusCode = parsed;
  }
  const errorSummary = params.get("error_summary");
  if (errorSummary && errorSummary.trim()) state.errorSummary = errorSummary.trim();
  const minDuration = params.get("min_duration_ms");
  if (minDuration && /^\d+$/.test(minDuration)) {
    const parsed = Number(minDuration);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.minDurationMs = parsed;
  }
  const maxDuration = params.get("max_duration_ms");
  if (maxDuration && /^\d+$/.test(maxDuration)) {
    const parsed = Number(maxDuration);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.maxDurationMs = parsed;
  }
  const minFirstToken = params.get("min_first_token_ms");
  if (minFirstToken && /^\d+$/.test(minFirstToken)) {
    const parsed = Number(minFirstToken);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.minFirstTokenMs = parsed;
  }
  const maxFirstToken = params.get("max_first_token_ms");
  if (maxFirstToken && /^\d+$/.test(maxFirstToken)) {
    const parsed = Number(maxFirstToken);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.maxFirstTokenMs = parsed;
  }
  const minPostFirstToken = params.get("min_post_first_token_ms");
  if (minPostFirstToken && /^\d+$/.test(minPostFirstToken)) {
    const parsed = Number(minPostFirstToken);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.minPostFirstTokenMs = parsed;
  }
  const maxPostFirstToken = params.get("max_post_first_token_ms");
  if (maxPostFirstToken && /^\d+$/.test(maxPostFirstToken)) {
    const parsed = Number(maxPostFirstToken);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.maxPostFirstTokenMs = parsed;
  }
  const minGenerationTps = params.get("min_generation_tps");
  if (minGenerationTps && /^\d+$/.test(minGenerationTps)) {
    const parsed = Number(minGenerationTps);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.minGenerationTps = parsed;
  }
  const maxGenerationTps = params.get("max_generation_tps");
  if (maxGenerationTps && /^\d+$/.test(maxGenerationTps)) {
    const parsed = Number(maxGenerationTps);
    if (Number.isSafeInteger(parsed) && parsed >= 1) state.maxGenerationTps = parsed;
  }
  const searchRecovery = params.get("search_recovery");
  if (searchRecovery && isLogSearchRecoveryFilter(searchRecovery)) state.searchRecovery = searchRecovery;
  const scene = params.get("scene");
  if (scene && isClaudeScene(scene)) state.scene = scene;
  const from = params.get("from");
  const to = params.get("to");
  if (from && to) {
    const drilldown: LogDrilldownFilter = { from, to };
    const calendarTz = params.get("tz");
    if (calendarTz) drilldown.calendar_tz = calendarTz;
    if (params.get("model_none") === "1") {
      drilldown.model = null;
    } else {
      const model = params.get("model");
      if (model) drilldown.model = model;
    }
    state.drilldown = drilldown;
  }
  return state;
}

/** Serializes non-default filters; returns "" for the unfiltered view. */
export function logFiltersToQuery(filters: LogFilterState): string {
  const params = new URLSearchParams();
  if (filters.route !== "all") params.set("route", filters.route);
  if (filters.status !== "all") params.set("status", filters.status);
  if (filters.host !== ALL_HOSTS_FILTER && filters.host) params.set("host", filters.host);
  if (filters.search) params.set("q", filters.search);
  if (filters.responseModel !== undefined) params.set("response_model", filters.responseModel ?? "");
  if (filters.keyName !== undefined) params.set("key_name", filters.keyName ?? "");
  if (filters.profileId !== undefined) params.set("profile_id", filters.profileId ?? "");
  if (filters.outcome !== undefined) params.set("outcome", filters.outcome ?? "");
  if (filters.resultCategory !== undefined) params.set("result_category", filters.resultCategory ?? "");
  if (filters.endpoint !== undefined) params.set("endpoint", filters.endpoint);
  if (filters.statusCode !== undefined) params.set("status_code", String(filters.statusCode));
  if (filters.errorSummary !== undefined) params.set("error_summary", filters.errorSummary);
  if (filters.minDurationMs !== undefined) params.set("min_duration_ms", String(filters.minDurationMs));
  if (filters.maxDurationMs !== undefined) params.set("max_duration_ms", String(filters.maxDurationMs));
  if (filters.minFirstTokenMs !== undefined) params.set("min_first_token_ms", String(filters.minFirstTokenMs));
  if (filters.maxFirstTokenMs !== undefined) params.set("max_first_token_ms", String(filters.maxFirstTokenMs));
  if (filters.minPostFirstTokenMs !== undefined) params.set("min_post_first_token_ms", String(filters.minPostFirstTokenMs));
  if (filters.maxPostFirstTokenMs !== undefined) params.set("max_post_first_token_ms", String(filters.maxPostFirstTokenMs));
  if (filters.minGenerationTps !== undefined) params.set("min_generation_tps", String(filters.minGenerationTps));
  if (filters.maxGenerationTps !== undefined) params.set("max_generation_tps", String(filters.maxGenerationTps));
  if (filters.searchRecovery !== undefined) params.set("search_recovery", filters.searchRecovery);
  if (filters.scene !== undefined) params.set("scene", filters.scene);
  if (filters.drilldown) {
    params.set("from", filters.drilldown.from);
    params.set("to", filters.drilldown.to);
    if (filters.drilldown.calendar_tz) params.set("tz", filters.drilldown.calendar_tz);
    if (filters.drilldown.model === null) {
      params.set("model_none", "1");
    } else if (filters.drilldown.model) {
      params.set("model", filters.drilldown.model);
    }
  }
  return params.toString();
}

/**
 * Builds the hash for the current page. Only the log-backed pages (`#logs`
 * and `#samples`) carry filter state; every other page returns null so the
 * caller leaves its hash untouched. An expanded-row `open` id is preserved so
 * filter edits do not collapse the inspector.
 */
export function logFilterHash(filters: LogFilterState, currentHash: string): string | null {
  const page = currentHash.replace(/^#/, "").split("?")[0];
  if (page !== "logs" && page !== "samples") return null;
  const params = new URLSearchParams(logFiltersToQuery(filters));
  const open = readOpenLogIdFromHash(currentHash);
  if (open) params.set("open", open);
  const query = params.toString();
  return query ? `#${page}?${query}` : `#${page}`;
}

/** Reads the expanded request id from the hash (`#logs?…&open=<request_id>`). */
export function readOpenLogIdFromHash(hash: string): string | null {
  const open = hashQuery(hash)?.get("open");
  return open ? open : null;
}

/** Adds or removes `open` on a log-backed hash without touching filter params. */
export function withOpenLogIdHash(currentHash: string, requestId: string | null): string | null {
  const page = currentHash.replace(/^#/, "").split("?")[0];
  if (page !== "logs" && page !== "samples") return null;
  const params = new URLSearchParams(hashQuery(currentHash) ?? undefined);
  if (requestId) params.set("open", requestId);
  else params.delete("open");
  const query = params.toString();
  return query ? `#${page}?${query}` : `#${page}`;
}

/**
 * Keeps the address bar shareable without adding history entries: filters are
 * replaced in place, so Back still returns to the previously visited page.
 */
export function writeLogFiltersToHash(filters: LogFilterState): void {
  if (typeof window === "undefined") return;
  const nextHash = logFilterHash(filters, window.location.hash);
  if (nextHash === null || nextHash === window.location.hash) return;
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${window.location.search}${nextHash}`
  );
}

/** Mirrors the expanded log row into the hash (`open=…`), or removes it. */
export function writeOpenLogIdToHash(requestId: string | null): void {
  if (typeof window === "undefined") return;
  const nextHash = withOpenLogIdHash(window.location.hash, requestId);
  if (nextHash === null || nextHash === window.location.hash) return;
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${window.location.search}${nextHash}`
  );
}
