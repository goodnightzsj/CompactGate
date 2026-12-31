import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { ClaudeScene, LogDurationBucket, LogSpeedBucket, LogStatsMetric, LogStatsSnapshot, LogStatusKind, LogTrendPercentiles, LogUsageStatsSnapshot, RouteKind } from "../../shared/types.js";
import { DAY_MS, MAX_LOG_RANGE_DAYS } from "../../shared/log-range.js";
import { CLAUDE_SCENES } from "../../shared/claude-scheduling.js";
import { api, errorSummary } from "../shared/api.js";
import { isDocumentVisible, subscribeDocumentVisibility } from "../shared/document-visibility.js";
import { formatDurationMs } from "../shared/format.js";

export type AnalyticsGranularity = "hour" | "day";
/** Stats route scope: "all" sends no `route` param, the rest narrow every query. */
export type AnalyticsRouteFilter = "all" | RouteKind;
/** Stats Claude scene scope: "all" sends no `scene` param, the rest narrow every query. */
export type AnalyticsSceneFilter = "all" | ClaudeScene;
/** Stats request status scope: "all" sends no `status` param, the rest narrow every query. */
export type AnalyticsStatusFilter = "all" | LogStatusKind;
export type AnalyticsRange = LogStatsSnapshot["range"];
export type AnalyticsPreset = "24h" | "7d" | "30d";
export type SortDirection = "ascending" | "descending";
export interface SortPreference<K extends string> {
  key: K;
  direction: SortDirection;
}
type AnalyticsView = "full" | "usage";
type AnalyticsSnapshot<View extends AnalyticsView> = View extends "usage" ? LogUsageStatsSnapshot : LogStatsSnapshot;

export interface AnalyticsSnapshotCache<View extends AnalyticsView = "full"> {
  key: string;
  receivedAt: number;
  data: AnalyticsSnapshot<View>;
  preset: AnalyticsPreset | null;
}

/**
 * How often an open analytics page re-reads its statistics. The dashboard shows
 * a rolling "今日" bucket and 1/5-minute RPM, so a page left open drifted: the
 * numbers only moved when the user pressed 刷新, while the status line claimed
 * the page updates on its own. Long enough not to hammer the log database on
 * every visit, short enough that the rolling rates stay meaningful.
 */
const STATS_REFRESH_MS = 60 * 1000;

export interface AnalyticsTrendPoint {
  key: string;
  label: string;
  requests: number;
  normal_requests: number;
  error_requests: number;
  usage_observed_requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  average_duration_ms: number | null;
  average_first_token_ms: number | null;
  average_post_first_token_ms: number | null;
  average_generation_tps: number | null;
  duration_p50_ms: number | null;
  duration_p95_ms: number | null;
  first_token_p50_ms: number | null;
  first_token_p95_ms: number | null;
  post_first_token_p50_ms: number | null;
  post_first_token_p95_ms: number | null;
  generation_p50_tps: number | null;
  generation_p95_tps: number | null;
}

export interface HourlyProfileBucket {
  hour: number;
  requests: number;
  error_requests: number;
  total_tokens: number;
}

/**
 * Folds the UTC hourly trend buckets into a local hour-of-day profile (0-23).
 * Sums are exact; the dashboard sends the viewer's IANA timezone as
 * `calendar_tz`, so the browser's local hour is the same calendar the server
 * groups by.
 */
export function hourlyProfile(trend: LogStatsSnapshot["trend"]): HourlyProfileBucket[] {
  const buckets = Array.from({ length: 24 }, (_, hour) => ({ hour, requests: 0, error_requests: 0, total_tokens: 0 }));
  for (const point of trend) {
    const date = new Date(point.bucket_start);
    if (Number.isNaN(date.getTime())) continue;
    const bucket = buckets[date.getHours()];
    bucket.requests += point.requests;
    bucket.error_requests += point.error_requests;
    bucket.total_tokens += point.total_tokens;
  }
  return buckets;
}

function durationBoundLabel(ms: number): string {
  return ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000}s` : formatDurationMs(ms);
}

/** Compact axis label for one duration histogram bucket, e.g. "100–300ms" or "≥ 30s". */
export function durationBucketLabel(bucket: Pick<LogDurationBucket, "min_ms" | "max_ms">): string {
  if (bucket.max_ms === null) return `≥ ${durationBoundLabel(bucket.min_ms)}`;
  if (bucket.min_ms === 0) return `< ${durationBoundLabel(bucket.max_ms)}`;
  if (bucket.max_ms < 1000) return `${bucket.min_ms}–${bucket.max_ms}ms`;
  if (bucket.min_ms % 1000 === 0 && bucket.max_ms % 1000 === 0) {
    return `${bucket.min_ms / 1000}–${bucket.max_ms / 1000}s`;
  }
  return `${durationBoundLabel(bucket.min_ms)}–${durationBoundLabel(bucket.max_ms)}`;
}

/** Compact label for one generation-rate histogram bucket in tokens per second, e.g. "10–30" or "≥ 240". */
export function speedBucketLabel(bucket: Pick<LogSpeedBucket, "min_tps" | "max_tps">): string {
  if (bucket.max_tps === null) return `≥ ${bucket.min_tps}`;
  if (bucket.min_tps === 0) return `< ${bucket.max_tps}`;
  return `${bucket.min_tps}–${bucket.max_tps}`;
}

export function fetchLogStats<View extends AnalyticsView = "full">(
  range: AnalyticsRange | AnalyticsPreset,
  includeOverview = false,
  signal?: AbortSignal,
  view?: View,
  compare?: "previous",
  route?: RouteKind,
  scene?: ClaudeScene,
  profileId?: string | null,
  status?: LogStatusKind,
  model?: string | null
): Promise<AnalyticsSnapshot<View>> {
  // Resolve relative ranges at request time, including timer/visibility refreshes.
  const { from, to, calendar_tz } = typeof range === "string" ? rangeForPreset(range) : range;
  const query = new URLSearchParams({ from, to });
  const zone = calendar_tz ?? (includeOverview ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined);
  if (zone) query.set("calendar_tz", zone);
  if (includeOverview) query.set("overview", "1");
  if (view === "usage") query.set("view", view);
  if (compare === "previous") query.set("compare", "previous");
  if (route) query.set("route", route);
  if (scene) query.set("scene", scene);
  if (profileId !== undefined) query.set("profile_id", profileId ?? "");
  if (status) query.set("status", status);
  if (model !== undefined) query.set("model", model ?? "");
  return api<AnalyticsSnapshot<View>>(`/api/logs/stats?${query.toString()}`, { signal });
}

/**
 * Signed percent change between two non-negative metrics, e.g. "+12.0%" or
 * "持平". A zero baseline has no finite percentage, so a move away from it
 * returns null; callers word that case themselves.
 */
export function percentChangeLabel(current: number, previous: number): string | null {
  if (previous === 0) return current === 0 ? "持平" : null;
  const change = ((current - previous) / previous) * 100;
  if (Math.abs(change) < 0.05) return "持平";
  return `${change > 0 ? "+" : "-"}${Math.abs(change).toFixed(1)}%`;
}

/**
 * Human-readable change against the equally long previous window, or null when
 * the snapshot carries no previous period. Percentages keep one decimal so a
 * small shift never reads as a flat line.
 */
export function periodDeltaLabel(current: number, previous: number | null | undefined): string | null {
  if (previous === null || previous === undefined) return null;
  if (previous === 0 && current !== 0) return "上一周期无数据";
  const label = percentChangeLabel(current, previous);
  if (label === null) return null;
  return label === "持平" ? "较上一周期持平" : `较上一周期 ${label}`;
}

export function useLogStats<View extends AnalyticsView = "full">(
  range: AnalyticsRange | AnalyticsPreset,
  options: {
    includeOverview?: boolean;
    transitionUpdates?: boolean;
    view?: View;
    snapshot?: RefObject<AnalyticsSnapshotCache<View> | null>;
    compare?: "previous";
    route?: RouteKind;
    scene?: ClaudeScene;
    /** Routing profile scope: undefined = all, null = unrecorded, string = exact profile id. */
    profileId?: string | null;
    status?: LogStatusKind;
    /** Effective response model scope: undefined = all, null = unknown model, string = exact model. */
    model?: string | null;
  } = {}
) {
  const { includeOverview = false, transitionUpdates = false, view, snapshot, compare, route, scene, profileId, status, model } = options;
  const key = JSON.stringify([view ?? "full", includeOverview, typeof range === "string" ? range : [range.from, range.to, range.calendar_tz], compare ?? null, route ?? null, scene ?? null, profileId === undefined ? [] : [profileId], status ?? null, model === undefined ? [] : [model]]);
  const [initial] = useState(() => snapshot?.current?.key === key ? snapshot.current : null);
  const [result, setResult] = useState<AnalyticsSnapshotCache<View> | null>(initial);
  const data = result?.data ?? null;
  const receivedAt = result?.receivedAt ?? null;
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => !initial || Date.now() - initial.receivedAt >= STATS_REFRESH_MS);
  const [revision, setRevision] = useState(0);
  const hasData = useRef(initial !== null);
  const documentVisible = useSyncExternalStore(subscribeDocumentVisibility, isDocumentVisible, () => false);
  const autoRefreshRef = useRef(false);
  const inFlight = useRef(false);
  const forceRefreshRef = useRef(false);
  const previousVisible = useRef(documentVisible);

  useEffect(() => {
    const resumed = documentVisible && !previousVisible.current;
    previousVisible.current = documentVisible;
    if (!documentVisible) {
      setLoading(false);
      return;
    }
    const forceRefresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    const cached = snapshot?.current;
    if (!forceRefresh && !resumed && cached?.key === key && Date.now() - cached.receivedAt < STATS_REFRESH_MS) {
      setResult(cached);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    inFlight.current = true;
    let transition: ViewTransition | null = null;
    const isAutoRefresh = resumed || autoRefreshRef.current;
    autoRefreshRef.current = false;
    const reportError = (cause: unknown) => {
      if (!controller.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError")) {
        setError(errorSummary(cause));
      }
    };
    setError(null);
    setLoading(true);
    void fetchLogStats(range, includeOverview, controller.signal, view, compare, route, scene, profileId, status, model).then(async (nextData) => {
      if (controller.signal.aborted) return;
      const commit = () => {
        if (controller.signal.aborted) return;
        const receivedAt = Date.now();
        const result = { key, receivedAt, data: nextData, preset: typeof range === "string" ? range : null };
        if (snapshot) snapshot.current = result;
        setResult(result);
        hasData.current = true;
      };
      if (
        transitionUpdates &&
        !isAutoRefresh &&
        hasData.current &&
        typeof document.startViewTransition === "function" &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        transition = document.startViewTransition(() => {
          // Skipping a transition still runs its callback. A newer range may
          // already own the page by the time the browser invokes this one.
          if (!controller.signal.aborted) flushSync(commit);
        });
        void transition.ready.catch(reportError);
        void transition.finished.catch(reportError);
        await transition.updateCallbackDone;
      } else {
        commit();
      }
    }).catch(reportError).finally(() => {
      if (!controller.signal.aborted) {
        inFlight.current = false;
        setLoading(false);
      }
    });

    return () => {
      inFlight.current = false;
      controller.abort();
      transition?.skipTransition();
    };
  }, [compare, documentVisible, includeOverview, key, model, range, revision, route, scene, snapshot, status, transitionUpdates, view]);
  // Poll only while the tab is visible: a hidden tab re-reading a large log
  // query every minute is pure cost, and its numbers would be stale the moment
  // it came back anyway. Coming back into view refreshes at once rather than
  // waiting out the interval, so the gap the user actually notices is covered.
  useEffect(() => {
    if (!documentVisible) {
      return;
    }

    const bump = () => {
      if (inFlight.current) return;
      // An automatic refresh must not drive a view transition: that cross-fade
      // belongs to a range change the user asked for, and one every minute would
      // flicker the whole panel for no reason.
      autoRefreshRef.current = true;
      forceRefreshRef.current = true;
      setRevision((current) => current + 1);
    };
    let interval: number | undefined;
    const timeout = window.setTimeout(() => {
      bump();
      interval = window.setInterval(bump, STATS_REFRESH_MS);
    }, receivedAt !== null && Date.now() - receivedAt < STATS_REFRESH_MS
      ? receivedAt + STATS_REFRESH_MS - Date.now() : STATS_REFRESH_MS);
    return () => {
      window.clearTimeout(timeout);
      window.clearInterval(interval);
    };
  }, [documentVisible, receivedAt]);

  return {
    data,
    preset: result?.preset ?? null,
    error,
    loading,
    refresh: () => {
      autoRefreshRef.current = false;
      forceRefreshRef.current = true;
      setRevision((current) => current + 1);
    }
  };
}

export function platformBreakdown(rows: LogStatsSnapshot["by_route"]) {
  const result = {
    GPT: { requests: 0, error_requests: 0, total_tokens: 0, durationWeighted: 0, durationRequests: 0 },
    Claude: { requests: 0, error_requests: 0, total_tokens: 0, durationWeighted: 0, durationRequests: 0 }
  };
  for (const row of rows) {
    const platform = row.route === "claude" ? result.Claude : result.GPT;
    platform.requests += row.requests;
    platform.error_requests += row.error_requests;
    platform.total_tokens += row.total_tokens;
    // Weight each route's average by its requests; exact while every row has a
    // duration, and the best available estimate when some rows lack one.
    if (row.average_duration_ms !== null) {
      platform.durationWeighted += row.average_duration_ms * row.requests;
      platform.durationRequests += row.requests;
    }
  }
  const summarize = (label: "GPT" | "Claude") => {
    const platform = result[label];
    return {
      label,
      requests: platform.requests,
      error_requests: platform.error_requests,
      total_tokens: platform.total_tokens,
      average_duration_ms: platform.durationRequests > 0 ? platform.durationWeighted / platform.durationRequests : null
    };
  };
  return [summarize("GPT"), summarize("Claude")];
}

export function rangeForPreset(preset: AnalyticsPreset, now = Date.now()): AnalyticsRange {
  if (preset === "24h") {
    return {
      from: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
      to: new Date(now).toISOString()
    };
  }

  const end = new Date(now);
  const from = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  from.setDate(from.getDate() - (preset === "7d" ? 6 : 29));
  return {
    from: from.toISOString(),
    to: end.toISOString(),
    calendar_tz: Intl.DateTimeFormat().resolvedOptions().timeZone
  };
}

export function defaultUsageDates(now = new Date()): { from: string; to: string } {
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const from = new Date(to);
  from.setDate(from.getDate() - 6);
  return { from: inputDate(from), to: inputDate(to) };
}

export function dateInputsToRange(fromValue: string, toValue: string): AnalyticsRange {
  const from = parseInputDate(fromValue);
  const lastDay = parseInputDate(toValue);
  if (from.getTime() > lastDay.getTime()) {
    throw new Error("开始日期不能晚于结束日期。");
  }

  const calendarDays = Math.round((Date.UTC(
    lastDay.getFullYear(),
    lastDay.getMonth(),
    lastDay.getDate()
  ) - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / DAY_MS) + 1;
  if (calendarDays > MAX_LOG_RANGE_DAYS) {
    throw new Error("日期范围最多为 31 天。");
  }

  const to = new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate() + 1);
  return { from: from.toISOString(), to: to.toISOString(), calendar_tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

export function groupTrend(
  snapshot: Pick<LogStatsSnapshot, "range" | "trend" | "daily_trend">,
  granularity: AnalyticsGranularity
): AnalyticsTrendPoint[] {
  const formatter = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    ...(granularity === "hour" ? { hour: "2-digit" } : snapshot.daily_trend ? { timeZone: "UTC" } : {})
  });
  if (granularity === "day" && snapshot.daily_trend) {
    return snapshot.daily_trend.map(point => {
      const day = emptyTrendPoint(point.date, formatter.format(new Date(point.date + "T00:00:00Z")));
      addMetric(day, point);
      copyTrendPercentiles(day, point);
      return day;
    });
  }
  const grouped = new Map<string, AnalyticsTrendPoint>();
  for (const point of snapshot.trend) {
    const date = new Date(point.bucket_start);
    const key = granularity === "hour" ? point.bucket_start : inputDate(date);
    const current = grouped.get(key) ?? emptyTrendPoint(key, formatter.format(date));
    addMetric(current, point);
    // Hourly rows map one-to-one; folding hours into days without daily_trend
    // cannot derive exact percentiles, so those stay null.
    if (granularity === "hour") copyTrendPercentiles(current, point);
    grouped.set(key, current);
  }

  return granularity === "hour"
    ? filledHours(snapshot.range, grouped, formatter)
    : filledDays(snapshot.range, grouped, formatter);
}

export interface SceneTrendBucket {
  key: string;
  label: string;
  total: number;
  series: Array<{ scene: ClaudeScene; requests: number; error_requests: number }>;
}

/**
 * Folds the hourly UTC scene_trend rows onto the same filled buckets the main
 * trend chart uses, so both charts share x-axis keys, labels and granularity.
 */
export function groupSceneTrend(
  snapshot: Pick<LogStatsSnapshot, "range" | "trend" | "daily_trend" | "scene_trend">,
  granularity: AnalyticsGranularity
): SceneTrendBucket[] {
  const points = groupTrend(snapshot, granularity);
  const totals = new Map<string, Map<ClaudeScene, { requests: number; error_requests: number }>>();
  for (const row of snapshot.scene_trend) {
    const key = granularity === "hour" ? row.bucket_start : inputDate(new Date(row.bucket_start));
    let byScene = totals.get(key);
    if (!byScene) {
      byScene = new Map();
      totals.set(key, byScene);
    }
    const entry = byScene.get(row.scene) ?? { requests: 0, error_requests: 0 };
    entry.requests += row.requests;
    entry.error_requests += row.error_requests;
    byScene.set(row.scene, entry);
  }
  return points.map((point) => {
    const byScene = totals.get(point.key);
    const series = CLAUDE_SCENES.flatMap((scene) => {
      const entry = byScene?.get(scene);
      return entry ? [{ scene, ...entry }] : [];
    });
    return {
      key: point.key,
      label: point.label,
      total: series.reduce((sum, row) => sum + row.requests, 0),
      series
    };
  });
}

/**
 * Converts one trend bucket key into a log drilldown window: an hourly ISO
 * bucket becomes [start, start + 1h), a local calendar day keeps its day
 * range and time zone. Shared by the main trend charts and scene trend.
 */
export function trendBucketRange(
  bucket: { key: string },
  granularity: AnalyticsGranularity
): { from: string; to: string; calendar_tz?: string } {
  if (granularity === "hour") {
    const start = Date.parse(bucket.key);
    return {
      from: new Date(start).toISOString(),
      to: new Date(start + 60 * 60 * 1000).toISOString()
    };
  }
  const range = dateInputsToRange(bucket.key, bucket.key);
  return { from: range.from, to: range.to, calendar_tz: range.calendar_tz };
}

export interface TrendPeriodLogFilter {
  from: string;
  to: string;
  calendar_tz?: string;
  route?: RouteKind;
  scene?: ClaudeScene;
  profile_id?: string | null;
  status?: LogStatusKind;
  model?: string | null;
}

/**
 * Builds the log drilldown filter for one trend bucket, keeping the stats
 * scope (route, scene, profile including unrecorded null, status, model)
 * without leaking a calendar-day timezone into an hourly window.
 */
export function trendPeriodLogFilter(
  point: { key: string },
  granularity: AnalyticsGranularity,
  scope: Pick<LogStatsSnapshot["range"], "route" | "scene" | "profile_id" | "status" | "model"> & { calendar_tz?: string }
): TrendPeriodLogFilter {
  const { route, scene, profile_id, status, model } = scope;
  return {
    ...trendBucketRange(point, granularity),
    ...(route ? { route } : {}),
    ...(scene ? { scene } : {}),
    ...(profile_id !== undefined ? { profile_id } : {}),
    ...(status ? { status } : {}),
    ...(model !== undefined ? { model } : {})
  };
}

/** Nulls always sort last; ties keep their source order in both directions. */
export function compareSortValues(
  a: number | null,
  b: number | null,
  direction: SortDirection,
  leftIndex: number,
  rightIndex: number
): number {
  if (a === null && b === null) return leftIndex - rightIndex;
  if (a === null) return 1;
  if (b === null) return -1;
  if (a === b) return leftIndex - rightIndex;
  const order = a < b ? -1 : 1;
  return direction === "ascending" ? order : -order;
}

/** Clicking the active descending column flips it; any other column starts descending. */
export function nextSort<K extends string>(
  previous: SortPreference<K>,
  key: K
): SortPreference<K> {
  return {
    key,
    direction: previous.key === key && previous.direction === "descending" ? "ascending" : "descending"
  };
}

export function roundMetric(value: number | null): number | null {
  return value === null ? null : Math.round(value);
}

const GENERATION_SPEED_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** One decimal like the per-log 生成速度 label; null renders as "-". */
export function formatGenerationSpeed(value: number | null): string {
  return value === null ? "-" : `${GENERATION_SPEED_FORMAT.format(value)} tok/s`;
}

export function averageDurationMeta(average: number | null): string | null {
  return average === null ? null : `平均 ${formatDurationMs(Math.round(average))}`;
}

/** Cache hit percentage used for sorting; null when there is no input to divide by. */
export function cacheHitRateValue(inputTokens: number, cacheReadTokens: number): number | null {
  return inputTokens === 0 ? null : Math.min(100, (cacheReadTokens / inputTokens) * 100);
}

export function cacheHitRate(inputTokens: number, cacheReadTokens: number): string {
  const value = cacheHitRateValue(inputTokens, cacheReadTokens);
  return value === null ? "-" : `${value.toFixed(1)}%`;
}

function filledHours(
  range: AnalyticsRange,
  grouped: Map<string, AnalyticsTrendPoint>,
  formatter: Intl.DateTimeFormat
): AnalyticsTrendPoint[] {
  const cursor = new Date(range.from);
  cursor.setUTCMinutes(0, 0, 0);
  const end = Date.parse(range.to);
  const result: AnalyticsTrendPoint[] = [];
  while (cursor.getTime() < end) {
    const key = cursor.toISOString();
    result.push(grouped.get(key) ?? emptyTrendPoint(key, formatter.format(cursor)));
    cursor.setUTCHours(cursor.getUTCHours() + 1);
  }
  return result;
}

function filledDays(
  range: AnalyticsRange,
  grouped: Map<string, AnalyticsTrendPoint>,
  formatter: Intl.DateTimeFormat
): AnalyticsTrendPoint[] {
  const start = new Date(range.from);
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const end = Date.parse(range.to);
  const result: AnalyticsTrendPoint[] = [];
  while (cursor.getTime() < end) {
    const key = inputDate(cursor);
    result.push(grouped.get(key) ?? emptyTrendPoint(key, formatter.format(cursor)));
    cursor.setDate(cursor.getDate() + 1);
  }
  return result;
}

function emptyTrendPoint(key: string, label: string): AnalyticsTrendPoint {
  return {
    key,
    label,
    requests: 0,
    normal_requests: 0,
    error_requests: 0,
    usage_observed_requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
    average_duration_ms: null,
    average_first_token_ms: null,
    average_post_first_token_ms: null,
    average_generation_tps: null,
    duration_p50_ms: null,
    duration_p95_ms: null,
    first_token_p50_ms: null,
    first_token_p95_ms: null,
    post_first_token_p50_ms: null,
    post_first_token_p95_ms: null,
    generation_p50_tps: null,
    generation_p95_tps: null
  };
}

function copyTrendPercentiles(
  target: AnalyticsTrendPoint,
  source: Partial<LogTrendPercentiles>
): void {
  target.duration_p50_ms = source.duration_p50_ms ?? null;
  target.duration_p95_ms = source.duration_p95_ms ?? null;
  target.first_token_p50_ms = source.first_token_p50_ms ?? null;
  target.first_token_p95_ms = source.first_token_p95_ms ?? null;
  target.post_first_token_p50_ms = source.post_first_token_p50_ms ?? null;
  target.post_first_token_p95_ms = source.post_first_token_p95_ms ?? null;
  target.generation_p50_tps = source.generation_p50_tps ?? null;
  target.generation_p95_tps = source.generation_p95_tps ?? null;
}

function addMetric(target: AnalyticsTrendPoint, metric: LogStatsMetric): void {
  const previousRequests = target.requests;
  target.requests += metric.requests;
  target.normal_requests += metric.normal_requests;
  target.error_requests += metric.error_requests;
  target.usage_observed_requests += metric.usage_observed_requests;
  target.input_tokens += metric.input_tokens;
  target.output_tokens += metric.output_tokens;
  target.cache_read_tokens += metric.cache_read_tokens;
  target.cache_creation_tokens += metric.cache_creation_tokens;
  target.reasoning_tokens += metric.reasoning_tokens;
  target.total_tokens += metric.total_tokens;
  target.average_duration_ms = weightedAverage(target.average_duration_ms, previousRequests, metric.average_duration_ms, metric.requests);
  target.average_first_token_ms = weightedAverage(target.average_first_token_ms, previousRequests, metric.average_first_token_ms, metric.requests);
  target.average_post_first_token_ms = weightedAverage(target.average_post_first_token_ms, previousRequests, metric.average_post_first_token_ms, metric.requests);
  target.average_generation_tps = weightedAverage(target.average_generation_tps, previousRequests, metric.average_generation_tps, metric.requests);
}

/**
 * Hourly rows and daily_trend rows already carry one SQL average per bucket, so
 * a single add is exact. Combining hourly buckets into days without a
 * daily_trend can only weight by request count: the snapshot carries no
 * per-bucket sample count for rows with a missing duration (generation speed
 * uses the same request-count weight when folded).
 */
function weightedAverage(
  current: number | null,
  currentWeight: number,
  next: number | null,
  nextWeight: number
): number | null {
  if (next === null) return current;
  if (current === null || currentWeight === 0) return next;
  const weight = currentWeight + nextWeight;
  return weight === 0 ? next : (current * currentWeight + next * nextWeight) / weight;
}

export function parseInputDate(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    throw new Error("请选择有效日期。");
  }
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (inputDate(date) !== value) {
    throw new Error("请选择有效日期。");
  }
  return date;
}

export function inputDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
