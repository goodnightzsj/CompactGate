import type { LogDrilldownFilter, LogStatusKind, RouteKind } from "../../shared/types.js";
import { ALL_HOSTS_FILTER } from "./log-utils.js";

/** Log page filter state as carried in the location hash (`#logs?…`). */
export interface LogFilterState {
  route: "all" | RouteKind;
  status: "all" | LogStatusKind;
  host: string;
  search: string;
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
 * caller leaves its hash untouched.
 */
export function logFilterHash(filters: LogFilterState, currentHash: string): string | null {
  const page = currentHash.replace(/^#/, "").split("?")[0];
  if (page !== "logs" && page !== "samples") return null;
  const query = logFiltersToQuery(filters);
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
