/** Request log entries, capture records and statistics snapshot shapes. */
import type {
  ClaudeScene, ClientDisconnectPhase, CodexClientInfo, CompactResponseNormalizeReason,
  CompactResponseSyntheticSource, CompactionDiagnostics, LogStatusKind, OpenAiCompactionMode,
  OpenAiRequestDetectionSource, ProviderFamily, RequestResultCategory, RequestTransport,
  ResponseModelSource, RouteKind, StreamOutcome
} from "./types-core.js";
import type {
  LogSearchRecoveryFilter, WebSearchRecoveryLog, WebSearchRecoveryReason
} from "./types-config.js";

/** One source-stream attempt's measurements; never an additional billing counter. */
export interface GenerationSample {
  /** Elapsed from the logical request start to its first meaningful output event. */
  first_output_ms: number;
  /** First meaningful output to the source protocol's successful terminal event. */
  duration_ms: number;
  output_tokens: number;
}

export type DecisionStage =
  | "route"
  | "profile"
  | "credential"
  | "protocol"
  | "upstream"
  | "recovery"
  | "result";

/**
 * One bounded step of the per-request decision timeline. Values in `detail`
 * are primitives only — ids, labels, hosts, status codes, reason codes — never
 * headers, credentials, bodies or free-form upstream text.
 */
export interface DecisionTraceEvent {
  /** 1-based position in the request's event stream; gaps mean middle events were dropped. */
  seq: number;
  /** Milliseconds since the request started. */
  at_ms: number;
  stage: DecisionStage;
  outcome: string;
  summary: string;
  detail?: Record<string, string | number | boolean | null>;
}

export interface RequestDecisionTrace {
  version: 1;
  events: DecisionTraceEvent[];
  /** Events removed from the middle when the timeline exceeded its bound. */
  dropped_events: number;
}

export interface RequestLogEntry {
  /** SQLite insert ID; absent on unpersisted events and legacy payloads. */
  sequence?: number;
  time: string;
  completed_at: string;
  route: RouteKind;
  /** Detected Claude scene for Claude requests; null on other routes and legacy rows. */
  claude_scene?: ClaudeScene | null;
  /** Routing profile that carried the request; null when no profile applied or on legacy rows. */
  profile_id?: string | null;
  profile_name?: string | null;
  compaction_mode?: OpenAiCompactionMode | null;
  compaction_detection_source?: OpenAiRequestDetectionSource | null;
  method: string;
  path: string;
  endpoint: string;
  request_type: RequestTransport;
  reasoning_effort: string | null;
  request_summary: string | null;
  incoming_request_body: string | null;
  upstream_request_body: string | null;
  upstream_response_body: string | null;
  client_response_body: string | null;
  body_status: "none" | "present" | "purged";
  compact_response_normalized: boolean;
  compact_response_normalize_reason: CompactResponseNormalizeReason | null;
  compact_response_synthetic_source: CompactResponseSyntheticSource | null;
  compaction_diagnostics?: CompactionDiagnostics | null;
  source_model: string | null;
  target_model: string | null;
  response_model: string | null;
  response_model_source?: ResponseModelSource;
  effective_response_model?: string | null;
  codex_client?: CodexClientInfo | null;
  status: number;
  upstream_status?: number | null;
  stream_terminal_event?: string | null;
  client_disconnect_phase?: ClientDisconnectPhase;
  stream_outcome?: StreamOutcome | null;
  /** Unified semantic result category; null on legacy rows. */
  result_category?: RequestResultCategory | null;
  stream_oversized_event_count?: number;
  upstream_response_truncated?: boolean;
  duration_ms: number;
  /** Time to the first upstream response data chunk, not the first generated token. */
  first_token_ms: number | null;
  generation_sample?: GenerationSample | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cached_output_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_tokens: number | null;
  additive_cached_input_tokens: boolean;
  additive_cached_output_tokens: boolean;
  total_tokens: number | null;
  /** Present when the original stored total differs from the effective total of the row. */
  stored_total_tokens?: number | null;
  upstream_host: string;
  user_agent: string | null;
  /**
   * The name of the key that carried the request: a pooled entry's label, or
   * the owning profile's name for the route's own `api_key`. Null when no
   * profile (and therefore no key identity) applies.
   */
  key_name: string | null;
  request_id: string;
  error_summary: string | null;
  provider_state_portability?: ProviderStatePortabilityLog | null;
  web_search_recovery?: WebSearchRecoveryLog | null;
  /** Why this request took the path it did; absent on legacy rows. */
  decision_trace?: RequestDecisionTrace | null;
  capture_path: string | null;
  capture_status: "none" | "pending" | "present" | "purged";
}

/**
 * Persisted SQLite body columns for one request. List, SSE and by-ID responses
 * never include these; the Studio reads them on demand through
 * `GET /api/logs/:request_id/body`.
 */
export interface StoredLogBodies {
  request_id: string;
  body_status: RequestLogEntry["body_status"];
  incoming_request_body: string | null;
  upstream_request_body: string | null;
  upstream_response_body: string | null;
  client_response_body: string | null;
}

export interface ProviderStatePortabilityLog {
  decision: "not_applicable" | "disabled" | "observed" | "recovery";
  trigger: "none" | "explicit_400" | "profile_switch_failure" | "legacy_failure_threshold" | "cached_recovery" | "confirmed_window_retry";
  recovery_unavailable?: boolean;
  target_state_free_success: boolean;
  conversation_hash: string | null;
  source_profile_id: string | null;
  target_profile_id: string | null;
  source_state_domain_hash: string | null;
  target_state_domain_hash: string;
  stateful_item_counts: {
    reasoning: number;
    encrypted_reasoning: number;
    invalid_encrypted_reasoning: number;
    encrypted_agent_messages?: number;
    encrypted_non_compaction_items?: number;
    compaction: number;
    previous_response_id: number;
  };
  attempts: Array<{
    strategy: "original" | "cpa" | "cross_domain" | "error_400";
    status: number;
    error_code: string | null;
    error_family?: "provider_state_compatibility";
    error_evidence?: "confirmed" | "candidate";
    body_hash: string;
    fidelity: "exact" | "summary" | "degraded";
    migration_counts: Record<string, number>;
  }>;
}

export interface LogBodyPurgeResult {
  rows_cleared: number;
  row_count_before: number;
  row_count_after: number;
  database_bytes_before: number;
  database_bytes_after: number;
}

export interface CaptureSerializedBody {
  byte_length: number;
  captured_byte_length: number;
  truncated: boolean;
  /**
   * Only present on a capture served through the API, where the server decodes
   * `base64` (decompressing it first when the section carried a
   * `content-encoding`). It is deliberately absent on disk: for a compressed
   * body the UTF-8 decode is both larger than the bytes it came from and
   * irreversible, so `base64` is the only recoverable copy. Captures written
   * before this change still carry it, which is why it stays optional.
   */
  text?: string;
  base64: string;
}

export interface CapturePayload {
  headers: Record<string, string | string[]>;
  body: CaptureSerializedBody;
}

export interface CaptureResponsePayload extends CapturePayload {
  status: number;
}

export interface CaptureRecord {
  request_id: string;
  time: string;
  completed_at: string;
  route: RouteKind;
  compaction_mode?: OpenAiCompactionMode | null;
  compaction_detection_source?: OpenAiRequestDetectionSource | null;
  method: string;
  path: string;
  upstream_url: string;
  upstream_host: string;
  source_model: string | null;
  target_model: string | null;
  response_model?: string | null;
  response_model_source?: ResponseModelSource;
  compact_bridge_replacements: number;
  compact_response_normalized: boolean;
  compact_response_normalize_reason: CompactResponseNormalizeReason | null;
  compact_response_synthetic_source: CompactResponseSyntheticSource | null;
  compaction_diagnostics?: CompactionDiagnostics | null;
  incoming_request: CapturePayload;
  upstream_request: CapturePayload;
  upstream_response: CaptureResponsePayload;
  client_response: CaptureResponsePayload | null;
  upstream_status?: number | null;
  stream_terminal_event?: string | null;
  client_disconnect_phase?: ClientDisconnectPhase;
  stream_outcome?: StreamOutcome | null;
  stream_oversized_event_count?: number;
  upstream_response_truncated?: boolean;
}

export interface LogPersistenceHealth {
  database_path: string;
  database_bytes: number;
  database_max_bytes: number | null;
  persist_error_count: number;
  last_persist_error: string | null;
  last_persist_error_at: string | null;
}

export interface LogCaptureHealth {
  /** Effective capture directory, or null when capture is disabled. */
  directory: string | null;
  /** Last known directory footprint; null while the first scan has not completed. */
  bytes: number | null;
  max_bytes: number;
}

export interface HostLogCount {
  host: string;
  total: number;
  primary: number;
  compact: number;
  claude: number;
}

/** Exact effective response model facet count; `model: null` is the unknown-model group. */
export interface ModelLogCount {
  model: string | null;
  total: number;
}

export type ProviderLogCounts = Record<"all" | ProviderFamily, number>;
export type StatusLogCounts = Record<"all" | LogStatusKind, number>;

/** Analytics drilldown: start time in [from, to), exact effective response model. */
export interface LogDrilldownFilter {
  from: string;
  to: string;
  /** Named time zone for a range selected as local calendar dates. */
  calendar_tz?: string;
  /** Omitted means all models; null selects the unobserved/unavailable group. */
  model?: string | null;
}

/**
 * Analytics drilldown target: the time range plus an optional exact filter
 * patch. Omitted filter fields reset to their defaults on the logs page; the
 * field set mirrors every log-page filter dimension.
 */
export type LogDrilldownTarget = LogDrilldownFilter & {
  host?: string;
  search?: string;
  keyName?: string | null;
  outcome?: StreamOutcome | null;
  resultCategory?: RequestResultCategory | null;
  endpoint?: string;
  statusCode?: number;
  errorSummary?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  minFirstTokenMs?: number;
  maxFirstTokenMs?: number;
  minPostFirstTokenMs?: number;
  maxPostFirstTokenMs?: number;
  minGenerationTps?: number;
  maxGenerationTps?: number;
  searchRecovery?: LogSearchRecoveryFilter;
  scene?: ClaudeScene;
  route?: RouteKind;
  profile_id?: string | null;
  status?: LogStatusKind;
};

export interface RequestLogPage {
  /** Highest persisted insert ID in this snapshot, across all filters. */
  latest_sequence?: number;
  /** Exclusive cursor for the next older page. Older servers only support offsets. */
  next_before_sequence?: number | null;
  logs: RequestLogEntry[];
  limit: number;
  offset: number;
  total: number;
  all_total: number;
  has_more: boolean;
  counts: Record<"all" | RouteKind, number>;
  provider_counts: ProviderLogCounts;
  status_counts: StatusLogCounts;
  host_counts: HostLogCount[];
  /**
   * Effective response model counts for the current query excluding the model
   * filter itself, ordered by total desc then model asc. Optional for older
   * servers that do not compute this facet.
   */
  model_counts?: ModelLogCount[];
}

export interface LogStatsMetric {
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
  /** Average post-first-token latency (duration minus first token) over rows with both samples. */
  average_post_first_token_ms: number | null;
  /** Average generation rate (output tokens per second) over rows with a valid generation sample. */
  average_generation_tps: number | null;
}

export interface LogStatsSummary extends LogStatsMetric {
  duration_p50_ms: number | null;
  duration_p95_ms: number | null;
  first_token_p50_ms: number | null;
  first_token_p95_ms: number | null;
  /** Post-first-token latency (duration minus first token) P50 over rows with both samples. */
  post_first_token_p50_ms: number | null;
  /** Post-first-token latency (duration minus first token) P95 over rows with both samples. */
  post_first_token_p95_ms: number | null;
  /** Generation rate P50 over rows with a valid generation sample. */
  generation_p50_tps: number | null;
  /** Generation rate P95 over rows with a valid generation sample. */
  generation_p95_tps: number | null;
  /** Valid total-duration samples behind the duration percentiles and average. */
  duration_samples: number;
  /** Valid first-token samples behind the first-token percentiles and average. */
  first_token_samples: number;
  /** Valid post-first-token samples behind the post-first-token percentiles and average. */
  post_first_token_samples: number;
  /** Valid generation samples behind the generation-rate percentiles and average. */
  generation_samples: number;
  average_rpm: number;
  average_tpm: number;
}

/**
 * Per-bucket latency percentiles over the same valid samples and rank formula
 * as the summary percentiles. Present on every trend and daily_trend row in
 * both views; null when the bucket has no samples for that column.
 */
export interface LogTrendPercentiles {
  duration_p50_ms?: number | null;
  duration_p95_ms?: number | null;
  first_token_p50_ms?: number | null;
  first_token_p95_ms?: number | null;
  post_first_token_p50_ms?: number | null;
  post_first_token_p95_ms?: number | null;
  generation_p50_tps?: number | null;
  generation_p95_tps?: number | null;
}

/** Usage view summary: the full summary without the latency percentiles and their sample counts. */
export type LogUsageSummary = Omit<LogStatsSummary,
  "duration_p50_ms" | "duration_p95_ms" | "first_token_p50_ms" | "first_token_p95_ms" |
  "post_first_token_p50_ms" | "post_first_token_p95_ms" |
  "generation_p50_tps" | "generation_p95_tps" |
  "duration_samples" | "first_token_samples" | "post_first_token_samples" | "generation_samples"
>;

/** The equally long window immediately before the requested range (`compare=previous`). */
export interface LogStatsPreviousPeriod<Summary = LogStatsSummary> {
  from: string;
  to: string;
  summary: Summary;
}

/** One HTTP status code bucket from the stats snapshot. */
export interface LogStatusBucket {
  status: number;
  requests: number;
  error_requests: number;
  total_tokens: number;
  average_duration_ms: number | null;
}

/** One upstream credential label bucket (null = unlabeled) from the stats snapshot. */
export interface LogCredentialBucket {
  credential: string | null;
  requests: number;
  error_requests: number;
  total_tokens: number;
  average_duration_ms: number | null;
}

/** One stream outcome bucket from the stats snapshot (full view only). */
export interface LogOutcomeBucket {
  /** null = no recorded outcome (legacy or unrecorded rows). */
  outcome: StreamOutcome | null;
  requests: number;
  error_requests: number;
  total_tokens: number;
  average_duration_ms: number | null;
}

/** One semantic result category bucket from the stats snapshot (full view only). */
export interface LogResultCategoryBucket {
  /** null = no recorded category (legacy rows). */
  category: RequestResultCategory | null;
  requests: number;
  error_requests: number;
  total_tokens: number;
  average_duration_ms: number | null;
}

/** One Claude scene bucket from the stats snapshot (full view only). */
export interface LogSceneBucket {
  scene: ClaudeScene;
  requests: number;
  error_requests: number;
  total_tokens: number;
  average_duration_ms: number | null;
}

/** One routing profile bucket from the stats snapshot (full view only). */
export interface LogProfileBucket
  extends Omit<LogStatsMetric, "normal_requests" | "average_first_token_ms" | "average_post_first_token_ms"> {
  /** null = no recorded profile (legacy rows or routes without profile selection). */
  profile_id: string | null;
  /** Latest recorded profile name for the bucket; null for the unrecorded group. */
  profile_name: string | null;
}

/** One UTC-hour Claude scene request bucket from the stats snapshot (full view only). */
export interface LogSceneTrendPoint {
  bucket_start: string;
  scene: ClaudeScene;
  requests: number;
  error_requests: number;
}

/** One trimmed, non-empty error summary bucket from the stats snapshot (full view only). */
export interface LogErrorBucket {
  error_summary: string;
  requests: number;
  error_requests: number;
  total_tokens: number;
  average_duration_ms: number | null;
}

/** One total-duration histogram bucket from the stats snapshot (full view only). */
export interface LogDurationBucket {
  min_ms: number;
  /** Exclusive upper bound; null for the open-ended last bucket. */
  max_ms: number | null;
  requests: number;
  error_requests: number;
}

/** One generation-rate histogram bucket from the stats snapshot (full view only). */
export interface LogSpeedBucket {
  min_tps: number;
  /** Exclusive upper bound in output tokens per second; null for the open-ended last bucket. */
  max_tps: number | null;
  requests: number;
  error_requests: number;
}

/** A slowest request with a duration sample (full view only). */
export interface LogSlowestRequest {
  request_id: string;
  time: string;
  status: number;
  route: RouteKind;
  endpoint: string;
  response_model: string | null;
  duration_ms: number;
  first_token_ms: number | null;
  is_error: boolean;
}

/** A slowest-generation request: lowest generation rate with a valid sample (full view only). */
export interface LogSlowestGenerationRequest extends LogSlowestRequest {
  /** Generation rate in output tokens per second, from the same stored sample as the summary. */
  generation_tps: number;
}

export interface LogStatsSnapshot {
  generated_at: string;
  range: Pick<LogDrilldownFilter, "from" | "to" | "calendar_tz"> & {
    includeOverview?: boolean;
    /** Route scope echoed back when the stats request filtered by route. */
    route?: RouteKind;
    /** Claude scene scope echoed back when the stats request filtered by scene. */
    scene?: ClaudeScene;
    /** Routing profile scope echoed back when the stats request filtered by profile (null = unrecorded). */
    profile_id?: string | null;
    /** Request status scope echoed back when the stats request filtered by status. */
    status?: LogStatusKind;
    /** Effective response model scope echoed back when the stats request filtered by model (null = unknown model). */
    model?: string | null;
  };
  retained_range: {
    oldest_at: string | null;
    newest_at: string | null;
  };
  summary: LogStatsSummary;
  /** Present only when the request asked for `compare=previous`. */
  previous?: LogStatsPreviousPeriod | null;
  trend: Array<LogStatsMetric & LogTrendPercentiles & { bucket_start: string }>;
  /** Dates covered by [from, to) in calendar_tz, including dates with no requests. */
  daily_trend?: Array<LogStatsMetric & LogTrendPercentiles & { date: string }>;
  by_route: Array<LogStatsMetric & { route: RouteKind }>;
  by_host: Array<LogStatsMetric & { host: string }>;
  by_model: Array<{
    model: string | null;
    requests: number;
    error_requests: number;
    usage_observed_requests: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    reasoning_tokens: number;
    total_tokens: number;
    average_duration_ms: number | null;
    /** Per-model average first-token latency over rows with a first-token sample. */
    average_first_token_ms: number | null;
    /** Per-model average post-first-token latency over rows with both samples. */
    average_post_first_token_ms: number | null;
    /** Per-model average generation rate (output tokens per second) over rows with a valid generation sample. */
    average_generation_tps: number | null;
    /** Per-model total-duration P50 over rows with a duration sample (full view only). */
    duration_p50_ms?: number | null;
    /** Per-model total-duration P95 over rows with a duration sample (full view only). */
    duration_p95_ms?: number | null;
    /** Per-model first-token P50 over rows with a first-token sample (full view only). */
    first_token_p50_ms?: number | null;
    /** Per-model first-token P95 over rows with a first-token sample (full view only). */
    first_token_p95_ms?: number | null;
    /** Per-model post-first-token P50 over rows with both samples (full view only). */
    post_first_token_p50_ms?: number | null;
    /** Per-model post-first-token P95 over rows with both samples (full view only). */
    post_first_token_p95_ms?: number | null;
    /** Per-model generation-rate P50 over rows with a valid generation sample (full view only). */
    generation_p50_tps?: number | null;
    /** Per-model generation-rate P95 over rows with a valid generation sample (full view only). */
    generation_p95_tps?: number | null;
    /** Per-model valid generation-rate samples (full view only). */
    generation_samples?: number;
    /** Per-model valid total-duration samples (full view only). */
    duration_samples?: number;
    /** Per-model valid first-token samples (full view only). */
    first_token_samples?: number;
    /** Per-model valid post-first-token samples (full view only). */
    post_first_token_samples?: number;
  }>;
  /**
   * Distinct effective response models in the current scope ignoring the model
   * filter, with request counts; powers the model filter picker. Older snapshots
   * may omit it, in which case clients fall back to `by_model`.
   */
  model_options?: Array<{ model: string | null; requests: number }>;
  by_endpoint: Array<{
    endpoint: string;
    requests: number;
    error_requests: number;
    total_tokens: number;
    average_duration_ms: number | null;
    /** Per-endpoint average first-token latency over rows with a first-token sample. */
    average_first_token_ms: number | null;
    /** Per-endpoint average post-first-token latency over rows with both samples. */
    average_post_first_token_ms: number | null;
    /** Per-endpoint total-duration P50 over rows with a duration sample (full view only). */
    duration_p50_ms?: number | null;
    /** Per-endpoint total-duration P95 over rows with a duration sample (full view only). */
    duration_p95_ms?: number | null;
    /** Per-endpoint first-token P50 over rows with a first-token sample (full view only). */
    first_token_p50_ms?: number | null;
    /** Per-endpoint first-token P95 over rows with a first-token sample (full view only). */
    first_token_p95_ms?: number | null;
    /** Per-endpoint post-first-token P50 over rows with both samples (full view only). */
    post_first_token_p50_ms?: number | null;
    /** Per-endpoint post-first-token P95 over rows with both samples (full view only). */
    post_first_token_p95_ms?: number | null;
    /** Per-endpoint valid total-duration samples (full view only). */
    duration_samples?: number;
    /** Per-endpoint valid first-token samples (full view only). */
    first_token_samples?: number;
    /** Per-endpoint valid post-first-token samples (full view only). */
    post_first_token_samples?: number;
  }>;
  /** Top HTTP status codes by request count (full view only). */
  by_status: LogStatusBucket[];
  /** Top upstream credential labels by request count (full view only). */
  by_credential: LogCredentialBucket[];
  /** Stream outcome buckets by request count (full view only). */
  by_outcome: LogOutcomeBucket[];
  /** Semantic result category buckets by request count (full view only). */
  by_result_category: LogResultCategoryBucket[];
  /** Claude scene buckets over rows with a recorded scene (full view only). */
  by_scene: LogSceneBucket[];
  /** Routing profile buckets including the unrecorded group (full view only). */
  by_profile: LogProfileBucket[];
  /** Hourly UTC Claude scene request buckets over rows with a recorded scene (full view only). */
  scene_trend: LogSceneTrendPoint[];
  /** Top non-empty error summaries by request count (full view only). */
  by_error: LogErrorBucket[];
  /** Native-search MCP fallback activity over rows with a valid web_search_recovery record (full view only). */
  search_recovery: LogSearchRecoveryStats;
  /** Total-duration histogram in ascending bucket order (full view only). */
  duration_histogram: LogDurationBucket[];
  /** First-token latency histogram in ascending bucket order (full view only). */
  first_token_histogram: LogDurationBucket[];
  /** Post-first-token latency (duration minus first token) histogram in ascending bucket order (full view only). */
  post_first_token_histogram: LogDurationBucket[];
  /** Generation-rate histogram in ascending tokens-per-second buckets (full view only). */
  generation_tps_histogram: LogSpeedBucket[];
  /** Slowest requests with a duration sample, descending (full view only). */
  slowest_requests: LogSlowestRequest[];
  /** Slowest requests with a first-token sample, descending (full view only). */
  slowest_first_token_requests: LogSlowestRequest[];
  /** Slowest requests with both duration and first-token samples, descending (full view only). */
  slowest_post_first_token_requests: LogSlowestRequest[];
  /** Requests with the lowest generation rate (valid sample), ascending (full view only). */
  slowest_generation_requests: LogSlowestGenerationRequest[];
  model_mappings: Array<{
    host: string;
    source_model: string | null;
    target_model: string | null;
    response_model: string | null;
  } & LogStatsMetric>;
  overview: {
    recent: {
      one_minute: LogStatsMetric;
      five_minutes: LogStatsSummary;
    };
    today: {
      from: string;
      to: string;
      summary: LogStatsMetric;
    };
    retained: {
      summary: LogStatsMetric;
    };
  } | null;
}

/** Search fallback aggregate for the selected range; counts only rows with a valid recovery record. */
export interface LogSearchRecoveryStats {
  requests: number;
  success_requests: number;
  failed_requests: number;
  running_requests: number;
  /** MCP searches executed across all fallback requests. */
  searches: number;
  reasons: Array<{
    reason: WebSearchRecoveryReason;
    requests: number;
    failed_requests: number;
    searches: number;
  }>;
  /** Requests grouped by the provider that produced the final answer (last entry of providers). */
  providers: Array<{ provider: "mysearch" | "tavily"; requests: number }>;
}

export type LogUsageStatsSnapshot = Omit<LogStatsSnapshot,
  "summary" | "by_route" | "by_host" | "by_status" | "by_credential" | "by_outcome" | "by_result_category" | "by_scene" | "scene_trend" | "by_error" | "search_recovery" | "duration_histogram" | "first_token_histogram" | "post_first_token_histogram" | "generation_tps_histogram" | "slowest_requests" | "slowest_first_token_requests" | "slowest_post_first_token_requests" | "slowest_generation_requests" | "model_mappings" | "overview" | "previous"
> & {
  view: "usage";
  summary: LogUsageSummary;
  /** Present only when the request asked for `compare=previous`. */
  previous?: LogStatsPreviousPeriod<LogUsageSummary> | null;
  overview: null;
};

export type LogAnalyticsSnapshot = LogStatsSnapshot | LogUsageStatsSnapshot;
