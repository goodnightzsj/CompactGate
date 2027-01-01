import type { LogDrilldownFilter, LogDrilldownTarget, LogStatusKind, RouteKind } from "../../shared/types.js";
import { isClaudeScene } from "../../shared/claude-scheduling.js";
import { isStreamOutcome } from "../../shared/stream-outcome.js";
import { isRequestResultCategory } from "../../shared/result-category.js";
import { isLogSearchRecoveryFilter } from "../../shared/web-search-recovery.js";
import { hashPage, hashQuery } from "../shared/hash-query.js";
import { ALL_HOSTS_FILTER, type LogFilterCriteria } from "./log-utils.js";

/** Log page filter state as carried in the location hash (`#logs?…`). */
export type LogFilterState = LogFilterCriteria;

export const DEFAULT_LOG_FILTERS: LogFilterState = {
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

function positiveIntParam(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name);
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

/**
 * Full filter state for an analytics drilldown: the target's time range (plus
 * any model condition) becomes the drilldown and its optional filter fields
 * replace the default view; omitted fields reset to the defaults.
 */
export function logFilterStateFromDrilldown(target: LogDrilldownTarget): LogFilterState {
  const {
    host, search, keyName, outcome, resultCategory, endpoint, statusCode, errorSummary,
    minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs,
    minGenerationTps, maxGenerationTps, searchRecovery, scene, route, profile_id, status, ...drilldown
  } = target;
  return {
    ...DEFAULT_LOG_FILTERS,
    route: route ?? "all",
    status: status ?? "all",
    host: host ?? ALL_HOSTS_FILTER,
    search: search ?? "",
    keyName, outcome, resultCategory, endpoint, statusCode, errorSummary,
    minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs,
    minGenerationTps, maxGenerationTps, searchRecovery, scene, profileId: profile_id, drilldown
  };
}

/** Reads the filter query out of a hash such as `#logs?route=claude&q=timeout`. */
export function readLogFiltersFromHash(hash: string): LogFilterState {
  const params = hashQuery(hash);
  if (!params) return { ...DEFAULT_LOG_FILTERS };
  const state: LogFilterState = { ...DEFAULT_LOG_FILTERS };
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
  const minDurationMs = positiveIntParam(params, "min_duration_ms");
  if (minDurationMs !== undefined) state.minDurationMs = minDurationMs;
  const maxDurationMs = positiveIntParam(params, "max_duration_ms");
  if (maxDurationMs !== undefined) state.maxDurationMs = maxDurationMs;
  const minFirstTokenMs = positiveIntParam(params, "min_first_token_ms");
  if (minFirstTokenMs !== undefined) state.minFirstTokenMs = minFirstTokenMs;
  const maxFirstTokenMs = positiveIntParam(params, "max_first_token_ms");
  if (maxFirstTokenMs !== undefined) state.maxFirstTokenMs = maxFirstTokenMs;
  const minPostFirstTokenMs = positiveIntParam(params, "min_post_first_token_ms");
  if (minPostFirstTokenMs !== undefined) state.minPostFirstTokenMs = minPostFirstTokenMs;
  const maxPostFirstTokenMs = positiveIntParam(params, "max_post_first_token_ms");
  if (maxPostFirstTokenMs !== undefined) state.maxPostFirstTokenMs = maxPostFirstTokenMs;
  const minGenerationTps = positiveIntParam(params, "min_generation_tps");
  if (minGenerationTps !== undefined) state.minGenerationTps = minGenerationTps;
  const maxGenerationTps = positiveIntParam(params, "max_generation_tps");
  if (maxGenerationTps !== undefined) state.maxGenerationTps = maxGenerationTps;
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
  const page = hashPage(currentHash);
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
  const page = hashPage(currentHash);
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
