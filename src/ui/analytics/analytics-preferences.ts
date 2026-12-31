import {
  defaultUsageDates,
  type AnalyticsGranularity,
  type AnalyticsPreset,
  type AnalyticsRouteFilter,
  type AnalyticsSceneFilter,
  type AnalyticsStatusFilter,
  type SortPreference
} from "./analytics-data.js";

/**
 * Preference model shared by the analytics pages and their URL hash codec.
 * Owning it here keeps the defaults single-sourced: the page fallback and the
 * URL round-trip compare against the same literals.
 */

export type AnalyticsSourceDimension = "platform" | "host";
export type AnalyticsDistributionMeasure = "requests" | "total_tokens";
export type LatencyTrendStat = "average" | "p50" | "p95";
export type ModelSortKey =
  | "requests"
  | "error_requests"
  | "average_duration_ms"
  | "average_first_token_ms"
  | "average_post_first_token_ms"
  | "duration_p50_ms"
  | "duration_p95_ms"
  | "first_token_p50_ms"
  | "first_token_p95_ms"
  | "post_first_token_p50_ms"
  | "post_first_token_p95_ms";
/** Endpoint latency rows expose the same numeric columns as the model latency table. */
export type EndpointSortKey = ModelSortKey;
export type ModelPathSortKey = "requests" | "error_requests" | "cache_hit_rate" | "total_tokens" | "average_duration_ms";
export type UsageModelSortKey =
  | "requests"
  | "error_requests"
  | "input_tokens"
  | "output_tokens"
  | "cache_read_tokens"
  | "cache_creation_tokens"
  | "cache_hit_rate"
  | "total_tokens"
  | "average_duration_ms"
  | "average_generation_tps";
/** Profile usage rows sort on the same metric keys as the model usage table. */
export type UsageProfileSortKey = UsageModelSortKey;

export interface AnalyticsPreferences {
  preset: AnalyticsPreset;
  sourceDimension: AnalyticsSourceDimension;
  sourceMeasure: AnalyticsDistributionMeasure;
  modelMeasure: AnalyticsDistributionMeasure;
  /** Local calendar days (YYYY-MM-DD) that take over the window while set. */
  customRange: { from: string; to: string } | null;
  /** Statistic plotted by the duration trend chart: mean, P50 or P95. */
  latencyTrend: LatencyTrendStat;
  /** Statistic plotted by the generation-speed trend chart: mean, P50 or P95. */
  speedTrend: LatencyTrendStat;
  /** Sort state of the model latency table; mirrored into `#analytics?sort=&dir=`. */
  modelSort: SortPreference<ModelSortKey>;
  /** Sort state of the model path table; mirrored into `#analytics?path_sort=&path_dir=`. */
  modelPathSort: SortPreference<ModelPathSortKey>;
  /** Sort state of the endpoint latency table; mirrored into `#analytics?endpoint_sort=&endpoint_dir=`. */
  endpointSort: SortPreference<EndpointSortKey>;
  /** Route scope applied to every statistics query; mirrored into `#analytics?route=`. */
  routeFilter: AnalyticsRouteFilter;
  /** Claude scene scope applied to every statistics query; mirrored into `#analytics?scene=`. */
  sceneFilter?: AnalyticsSceneFilter;
  /** Routing profile scope applied to every statistics query; `undefined` = all, `null` = unrecorded, mirrored into `#analytics?profile_id=`. */
  profileFilter?: string | null;
  /** Request status scope applied to every statistics query; mirrored into `#analytics?status=`. */
  statusFilter?: AnalyticsStatusFilter;
  /** Effective response model scope applied to every statistics query; `undefined` = all, `null` = unknown model, mirrored into `#analytics?model=`. */
  modelFilter?: string | null;
}

export interface UsagePreferences {
  from: string;
  to: string;
  granularity: AnalyticsGranularity;
  endpointMeasure: AnalyticsDistributionMeasure;
  /** Sort state of the model usage table; mirrored into `#usage?model_sort=&model_dir=`. */
  modelSort: SortPreference<UsageModelSortKey>;
  /** Route scope applied to every statistics query; mirrored into `#usage?route=`. */
  routeFilter: AnalyticsRouteFilter;
  /** Claude scene scope applied to every statistics query; mirrored into `#usage?scene=`. */
  sceneFilter?: AnalyticsSceneFilter;
  /** Routing profile scope applied to every statistics query; `undefined` = all, `null` = unrecorded, mirrored into `#usage?profile_id=`. */
  profileFilter?: string | null;
  /** Request status scope applied to every statistics query; mirrored into `#usage?status=`. */
  statusFilter?: AnalyticsStatusFilter;
  /** Effective response model scope applied to every statistics query; `undefined` = all, `null` = unknown model, mirrored into `#usage?model=`. */
  modelFilter?: string | null;
  /** Sort state of the profile usage table; mirrored into `#usage?profile_sort=&profile_dir=`. */
  profileSort?: SortPreference<UsageProfileSortKey>;
}

export const DEFAULT_ANALYTICS_PREFERENCES: AnalyticsPreferences = {
  preset: "24h",
  sourceDimension: "platform",
  sourceMeasure: "requests",
  modelMeasure: "requests",
  customRange: null,
  latencyTrend: "average",
  speedTrend: "average",
  modelSort: { key: "requests", direction: "descending" },
  modelPathSort: { key: "requests", direction: "descending" },
  endpointSort: { key: "requests", direction: "descending" },
  routeFilter: "all"
};

export const DEFAULT_USAGE_MODEL_SORT: SortPreference<UsageModelSortKey> = { key: "requests", direction: "descending" };
export const DEFAULT_USAGE_PROFILE_SORT: SortPreference<UsageProfileSortKey> = DEFAULT_USAGE_MODEL_SORT;

/** Today-anchored usage defaults; the range is the last seven local calendar days. */
export function defaultUsagePreferences(now = new Date()): UsagePreferences {
  return {
    ...defaultUsageDates(now),
    granularity: "day",
    endpointMeasure: "requests",
    modelSort: DEFAULT_USAGE_MODEL_SORT,
    routeFilter: "all"
  };
}
