/** Shared with oauth.ts; defined here so the two shared modules stay acyclic. */
export type OAuthAccountStatus = "connected" | "expired" | "needs_reauth" | "disconnected" | "missing";

export type RouteKind = "primary" | "compact" | "claude";
export type ProviderFamily = "openai" | "claude";
export type UpstreamProtocol = "openai_responses" | "anthropic_messages" | "openai_chat";
export type ProtocolTranslationMode = "passthrough" | "translate";
export type LogStatusKind = "normal" | "error";
export type ClientDisconnectPhase = "none" | "before_headers" | "before_terminal" | "after_terminal";
export type ResponseModelSource = "upstream" | "target_fallback" | "unavailable";
export type StreamOutcome =
  | "success"
  | "upstream_http_error"
  | "upstream_stream_error"
  | "upstream_stream_incomplete"
  | "client_cancel"
  | "client_cancel_after_terminal"
  | "timeout"
  | "upstream_request_error";
/** Semantic request result shared by both key pools, logs and analytics. */
export type RequestResultCategory =
  | "success"
  | "client_cancel"
  | "auth"
  | "quota"
  | "rate_limit"
  | "model_incompatible"
  | "request_shape"
  | "transient";
export type CredentialScope = "primary" | "compact" | "claude" | "claude_primary" | "claude_compact";
export type CredentialSource = "config" | "env" | "oauth" | "missing";
export type ConfigProfileScope = "codex" | "claude";
export type RouteUrlPresetKind = "codex_primary" | "codex_compact" | "claude_primary" | "claude_compact";
export type RequestTransport = "http" | "stream";
export type OpenAiCompactionMode = "local" | "remote_v1" | "remote_v2";
export type OpenAiRequestDetectionSource = "path" | "input" | "body_metadata" | "header_metadata";
export type CompactResponseNormalizeReason =
  | "malformed_json"
  | "missing_response_compaction_object"
  | "missing_compaction_output";
export type CompactResponseSyntheticSource = "upstream_response" | "request_input";

export interface CompactionDiagnostics {
  implementation: string | null;
  request_item_count: number;
  request_trigger_count: number;
  response_item_count: number;
}

export type PrimaryReasoningEffort = "" | "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type PrimaryStatePortabilityMode = "off" | "recover_on_error";
export type CompactModelMode = "linked" | "custom";
export type CompactUpstreamMode = "split" | "primary";
export type ClaudeModelMapRole = "default" | "opus" | "sonnet" | "haiku" | "reasoning" | "subagent";
export type ClaudeScene = "default" | "long_context" | "background" | "web_search" | "thinking" | "image";

export type ClaudeModelMap = Record<ClaudeModelMapRole, string>;
export interface ClaudeSceneTarget {
  profile_id: string;
  model: string;
}
export type ClaudeSceneMap = Record<ClaudeScene, ClaudeSceneTarget>;

export interface CodexClientInfo {
  name: string;
  raw_version: string;
  base_version: string | null;
  variant: string | null;
  is_fork: boolean;
}

export interface CodexObservedClient extends CodexClientInfo {
  last_observed_at: string;
  protocols: OpenAiCompactionMode[];
}

export interface CodexVersionStatus {
  local_client: CodexClientInfo | null;
  local_source: "local_cli" | "unavailable";
  last_checked_at: string | null;
  observed_clients: CodexObservedClient[];
  observed_protocol: OpenAiCompactionMode | "mixed" | "unknown";
  observed_at: string | null;
  protocol_source: "request" | "version_baseline" | "none";
  confidence: "observed" | "inferred" | "unknown";
  v2_default_from: string;
}

/**
 * Local model allow/deny filter. Names are exact upstream model names after
 * model mapping; `all` requires an empty list, the other modes require a
 * non-empty list. Route and key policies intersect and can only narrow.
 */
export type ModelAccessMode = "all" | "allowlist" | "denylist";

export interface ModelAccessPolicy {
  mode: ModelAccessMode;
  models: string[];
}

/**
 * Optional per-key admission limit. Absent means no hard cap and no queue.
 * `max_in_flight` caps concurrent upstream requests for the key instance,
 * `max_pending` caps FIFO waiters, and `max_wait_ms` bounds queue time (also
 * bounded by the request's remaining total timeout budget).
 */
export interface KeyAdmissionPolicy {
  max_in_flight: number;
  max_pending: number;
  max_wait_ms: number;
}

/** Optional local sliding-window request limit for one key instance. */
export interface KeyRateLimitPolicy {
  max_requests: number;
  window_ms: number;
}

/** Current sliding-window occupancy for a key with a local rate limit. */
export interface KeyRateLimitUsage {
  used: number;
  remaining: number;
  /** ISO wall-clock time when the oldest counted request leaves the window. */
  reset_at: string | null;
}

/**
 * One credential inside a profile's key pool. `id` is the stable handle the
 * patch merge and the failover health key on; renaming a label or reordering
 * must never mint a new one. `enabled` is operator intent only — runtime
 * cooldowns never touch it, and failure never permanently disables a key.
 */
export interface UpstreamApiKey {
  id: string;
  label: string;
  api_key: string;
  enabled: boolean;
  /** 0–100, higher first within this profile; omitted means 0. */
  priority?: number;
  /** Final upstream model for this key; overrides route/profile model mapping. */
  model_override?: string;
  /** Optional local model filter for this key; absent means all models. */
  model_access?: ModelAccessPolicy;
  /** Optional local concurrency cap and bounded FIFO wait queue for this key. */
  admission?: KeyAdmissionPolicy;
  /** Optional local request-rate limit for this key instance. */
  rate_limit?: KeyRateLimitPolicy;
}

/**
 * How a profile's keys consume the shared candidate `order`:
 * `fill_first` burns one key before the next (right default for rolling-window
 * subscriptions), `spread` shares the profile's order across its keys so the
 * top-K weighted pick distributes load (right for per-token relays).
 */
export type PrimaryKeyStrategy = "fill_first" | "spread";

export interface UpstreamConfig {
  base_url: string;
  api_key: string;
  /** Priority of the direct key in the pool; omitted means 0. */
  api_key_priority?: number;
  api_key_env: string;
  /** Server-side OAuth connection reference; never an access or refresh token. */
  oauth_account_id?: string;
  /**
   * Optional key pool. Absent or empty means the single `api_key` above is the
   * whole pool — the load path never materializes it into an entry, so an
   * explicitly empty array can never wipe a stored key.
   */
  api_keys?: UpstreamApiKey[];
  extra_headers: Record<string, string>;
  proxy_url: string;
  upstream_protocol: UpstreamProtocol;
  model_override?: string;
  /** Optional local model filter for the whole route; absent means all models. */
  model_access?: ModelAccessPolicy;
}

export interface PrimaryUpstreamConfig extends UpstreamConfig {
  reasoning_effort: PrimaryReasoningEffort;
  state_domain_id: string;
  key_strategy: PrimaryKeyStrategy;
  /**
   * Account-bound credentials (OAuth sessions, encrypted provider state pinned
   * to one account) must never leak onto another account through automatic
   * failover. `true` keeps the profile out of the automatic rotation pool while
   * leaving it fully usable through manual apply, a fixed active profile, or an
   * explicit `x-compactgate-profile` request.
   */
  rotation_opt_out: boolean;
  /**
   * Width of the sticky-only zone in seconds (sub2api's
   * `window_cost_sticky_reserve`, mapped onto observed traffic). When a key's
   * rate-limit cooldown expires it does not instantly take new sessions again —
   * for this many seconds it serves only the sessions already bound to it,
   * until a success proves the cap is clear. 0 disables the zone entirely.
   */
  sticky_reserve_seconds: number;
}

export interface ClaudeCompactConfig extends UpstreamConfig {
  upstream_mode: CompactUpstreamMode;
  model_override: string;
}

export interface ClaudePrimaryConfig extends UpstreamConfig {
  model_override: string;
  key_strategy: PrimaryKeyStrategy;
  rotation_opt_out: boolean;
  sticky_reserve_seconds: number;
}

export interface CompactConfig extends UpstreamConfig {
  upstream_mode: CompactUpstreamMode;
  model_mode: CompactModelMode;
  model_template: string;
  model_override: string;
}

export interface ClaudeConfig {
  primary: ClaudePrimaryConfig;
  compact: ClaudeCompactConfig;
  model_map: ClaudeModelMap;
  scene_map: ClaudeSceneMap;
  long_context_bytes: number;
}

export interface TimeoutConfig {
  primary_ms: number;
  compact_ms: number;
  claude_ms: number;
}

export interface LoggingConfig {
  redact_body: boolean;
  persist_body: boolean;
  keep_recent: number;
  capture_dir: string | null;
  capture_body_max_bytes: number;
  capture_dir_max_bytes: number;
  max_database_bytes: number;
}

export interface PrimaryFailoverConfig {
  auto_schedule: boolean;
  state_portability: PrimaryStatePortabilityMode;
  state_recovery_retention_hours?: number;
}

export interface CompactGateRuntimeConfig {
  listen: string;
  primary: PrimaryUpstreamConfig;
  compact: CompactConfig;
  claude: ClaudeConfig;
  timeouts: TimeoutConfig;
  logging: LoggingConfig;
  primary_failover: PrimaryFailoverConfig;
  web_search_fallback?: WebSearchFallbackConfig;
}

export interface WebSearchMcpEndpoint {
  url: string;
  authorization_env: string;
  tool_name: string;
}

export type WebSearchFallbackTrigger = "unsupported" | "search_failure" | "always";

export interface WebSearchFallbackConfig {
  mysearch: WebSearchMcpEndpoint;
  tavily: WebSearchMcpEndpoint;
  /** Native-search failure policy: explicit unsupported errors (default), any native failure, or always MCP. */
  on_error?: WebSearchFallbackTrigger;
  /** Upper bound on internal MCP searches per request (1-16, default 4). */
  max_searches?: number;
}

export type WebSearchRecoveryReason = "unsupported" | "remembered" | "wire_format" | "native_error" | "always";

export type WebSearchRecoveryOutcome = "running" | "success" | "failed";

/** Log page search_recovery filter: any record, a fallback outcome, or a trigger reason. */
export type LogSearchRecoveryFilter = "any" | "success" | "failed" | WebSearchRecoveryReason;

export interface WebSearchRecoveryLog {
  reason: WebSearchRecoveryReason;
  native_status: number | null;
  /** Truncated native failure summary when the fallback was triggered by an upstream error. */
  native_error?: string;
  providers: Array<"mysearch" | "tavily">;
  searches: number;
  model_rounds: number;
  outcome: WebSearchRecoveryOutcome;
}

export interface SavedCodexProfileConfig {
  primary: PrimaryUpstreamConfig;
  compact: CompactConfig;
}

export interface SavedClaudeProfileConfig {
  claude: ClaudeConfig;
}

export type SavedConfigProfileConfig =
  | SavedCodexProfileConfig
  | SavedClaudeProfileConfig
  | CompactGateRuntimeConfig;

export interface SavedConfigProfile {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  config: SavedConfigProfileConfig;
}

export interface SavedConfigProfileScopeState {
  profiles?: SavedConfigProfile[];
  active_profile_id?: string | null;
}

export interface SavedConfigProfileScopes {
  codex?: SavedConfigProfileScopeState;
  claude?: SavedConfigProfileScopeState;
}

export interface RouteUrlPreset {
  id: string;
  kind: RouteUrlPresetKind;
  base_url: string;
  api_key: string;
  api_key_env: string;
  host: string;
  created_at: string;
  updated_at: string;
  usage_count: number;
}

export interface PublicRouteUrlPreset {
  base_url_identity?: string;
  id: string;
  kind: RouteUrlPresetKind;
  base_url: string;
  api_key_env: string;
  stored_api_key: boolean;
  api_key_configured: boolean;
  host: string;
  created_at: string;
  updated_at: string;
  usage_count: number;
}

export interface CompactGateConfig extends CompactGateRuntimeConfig {
  /**
   * @deprecated Legacy combined profiles. Migrated into `profile_scopes` when a
   * loaded or imported config has none: each entry lands in the codex scope
   * unless its stored config carries nothing but the `claude` section.
   */
  profiles?: SavedConfigProfile[];
  /** @deprecated Legacy combined active profile. Migrated to whichever scope owns the referenced profile. */
  active_profile_id?: string | null;
  profile_scopes?: SavedConfigProfileScopes;
  route_url_presets?: RouteUrlPreset[];
}

export interface PublicConfigProfile {
  id: string;
  scope: ConfigProfileScope;
  name: string;
  created_at: string;
  updated_at: string;
  primary_base_url: string | null;
  primary_state_domain_id: string | null;
  primary_reasoning_effort: PrimaryReasoningEffort | null;
  compact_base_url: string | null;
  claude_primary_base_url: string | null;
  claude_compact_base_url: string | null;
  primary_host: string | null;
  compact_host: string | null;
  claude_primary_host: string | null;
  claude_compact_host: string | null;
  claude_primary_model_override: string | null;
  claude_compact_model_override: string | null;
  /** Present only when the profile configures a local model access policy. */
  primary_model_access?: string | null;
  compact_model_access?: string | null;
  claude_primary_model_access?: string | null;
  claude_compact_model_access?: string | null;
  claude_model_map: ClaudeModelMap | null;
  compact_upstream_mode: CompactUpstreamMode | null;
  claude_compact_upstream_mode: CompactUpstreamMode | null;
  primary_upstream_protocol: UpstreamProtocol | null;
  compact_upstream_protocol: UpstreamProtocol | null;
  claude_primary_upstream_protocol: UpstreamProtocol | null;
  claude_compact_upstream_protocol: UpstreamProtocol | null;
  stored_api_key_count: number;
  oauth_account_id?: string;
  compact_oauth_account_id?: string;
}

export interface PublicCredentialState {
  api_key_env: string;
  api_key_priority?: number;
  stored_api_key: boolean;
  /**
   * Trailing four characters of the route's own `api_key`, empty when none is
   * stored. The pool editor shows that key as its leading row, so it needs the
   * same amount to tell it apart as a pool entry's `tail` gives.
   */
  stored_api_key_tail: string;
  api_key_configured: boolean;
  api_key_source: CredentialSource;
  active_api_key_env: string | null;
  active_credential_scope: CredentialScope;
  oauth_account_id?: string;
  oauth_status?: OAuthAccountStatus;
}

/**
 * One key-pool entry as the Studio may see it: identity, label and enablement
 * are readable, the secret is reduced to its tail four characters — the amount
 * needed to tell two keys apart, never enough to replay.
 */
export interface PublicApiKeyEntry {
  id: string;
  label: string;
  tail: string;
  enabled: boolean;
  priority?: number;
  model_override?: string;
  model_access?: ModelAccessPolicy;
  admission?: KeyAdmissionPolicy;
  rate_limit?: KeyRateLimitPolicy;
}

export interface PublicUpstreamConfig extends PublicCredentialState {
  base_url_identity?: string;
  /** Opaque, process-local identity of the model catalogue connection. */
  model_source_revision: string;
  /** Opaque equality token for all stored connection material, including inactive keys. */
  connection_revision: string;
  base_url: string;
  host: string;
  extra_header_names: string[];
  proxy_configured: boolean;
  proxy_host: string | null;
  proxy_authenticated: boolean;
  upstream_protocol: UpstreamProtocol;
  model_override: string;
  /** Masked key-pool entries; null when the route has no pool. */
  api_keys: PublicApiKeyEntry[] | null;
  model_access?: ModelAccessPolicy;
}

export interface PublicCompactConfig extends PublicCredentialState {
  api_keys: PublicApiKeyEntry[] | null;
  model_access?: ModelAccessPolicy;
  connection_revision: string;
  base_url: string;
  host: string;
  extra_header_names: string[];
  proxy_configured: boolean;
  proxy_host: string | null;
  proxy_authenticated: boolean;
  upstream_protocol: UpstreamProtocol;
  upstream_mode: CompactUpstreamMode;
  model_mode: CompactModelMode;
  model_template: string;
  model_override: string;
}

export interface PublicClaudeConfig {
  primary: PublicUpstreamConfig & {
    model_override: string;
    key_strategy: PrimaryKeyStrategy;
    rotation_opt_out: boolean;
    sticky_reserve_seconds: number;
  };
  compact: PublicUpstreamConfig & { upstream_mode: CompactUpstreamMode; model_override: string };
  model_map: ClaudeModelMap;
  scene_map: ClaudeSceneMap;
  long_context_bytes: number;
}

export interface PublicConfigProfileScopeState {
  profiles: PublicConfigProfile[];
  active_profile_id: string | null;
}

export interface PublicConfigProfileScopes {
  codex: PublicConfigProfileScopeState;
  claude: PublicConfigProfileScopeState;
}

export interface ConfigBackupMetadata {
  id: string;
  created_at: string;
  size_bytes: number;
}

export interface ConfigBackupDiffEntry {
  /** Stable field identifier, e.g. "primary.base_url". */
  path: string;
  /** User-facing Chinese field label. */
  label: string;
  /** Value in the current saved config (secret-free summary). */
  current: string;
  /** Value in the backup (secret-free summary). */
  backup: string;
}

export interface ConfigBackupDiff {
  backup_id: string;
  changes: ConfigBackupDiffEntry[];
  truncated: boolean;
}

export interface ConfigImportPreview {
  changes: ConfigBackupDiffEntry[];
  truncated: boolean;
}

export interface ConfigDraftDiff {
  changes: ConfigBackupDiffEntry[];
  truncated: boolean;
}

export interface ConfigProfileDiff {
  scope: ConfigProfileScope;
  profile_id: string;
  profile_name: string;
  base_profile_id: string | null;
  base_profile_name: string | null;
  changes: ConfigBackupDiffEntry[];
  truncated: boolean;
}

export interface PublicConfig {
  listen: string;
  primary: PublicUpstreamConfig & {
    reasoning_effort: PrimaryReasoningEffort;
    state_domain_id: string;
    key_strategy: PrimaryKeyStrategy;
    rotation_opt_out: boolean;
    sticky_reserve_seconds: number;
  };
  compact: PublicCompactConfig;
  claude: PublicClaudeConfig;
  timeouts: TimeoutConfig;
  logging: LoggingConfig;
  primary_failover: PrimaryFailoverConfig;
  web_search_fallback?: WebSearchFallbackConfig;
  /** @deprecated Use profile_scopes.codex. */
  profiles: PublicConfigProfile[];
  /** @deprecated Use profile_scopes.codex.active_profile_id. */
  active_profile_id: string | null;
  profile_scopes: PublicConfigProfileScopes;
  route_url_presets: PublicRouteUrlPreset[];
  config_path: string;
  last_saved_at: string | null;
  /**
   * Opaque token for the config revision this snapshot was built from. Echo it
   * back as `revision` on `PATCH /api/config` to have the patch rejected
   * instead of applied when another client has saved in the meantime.
   */
  revision: string;
}

export type PrimarySelectionReason =
  | "explicit_profile"
  | "forced_profile"
  | "fixed_active"
  | "sticky"
  | "priority"
  | "recovering"
  | "model_not_available"
  | "empty";

export interface RoutePreviewSkippedCandidate {
  key_id: string;
  key_label: string | null;
  reason: string;
}

export interface RoutePreviewResponse {
  route: RouteKind;
  compaction_mode: OpenAiCompactionMode | null;
  detection_source: OpenAiRequestDetectionSource | null;
  method: string;
  path: string;
  upstream_url: string;
  upstream_host: string;
  ingress_protocol: UpstreamProtocol;
  upstream_protocol: UpstreamProtocol;
  translation_mode: ProtocolTranslationMode;
  source_model: string | null;
  target_model: string | null;
  body_rewritten: boolean;
  stream_removed: boolean;
  profile_id?: string | null;
  profile_name?: string | null;
  profile_source?: "explicit" | "scene" | "active";
  /** Why the primary profile/key was chosen; present for Codex primary plans. */
  profile_selection_reason?: PrimarySelectionReason;
  /** Pooled key the scheduler would use for this request; never the key value. */
  key_id?: string | null;
  key_label?: string | null;
  key_selection_reason?: ClaudeKeySelectionReason | null;
  /** Why local model access refused the request; absent when allowed. */
  model_access_error?: string;
  /** Hard-excluded candidates in automatic selection; absent when none. */
  skipped?: RoutePreviewSkippedCandidate[];
  claude_scene?: ClaudeScene;
  scene_text_bytes?: number;
  /** True when the preview was computed from an unsaved config draft, not the saved config. */
  used_draft?: boolean;
}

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
export interface LogProfileBucket {
  /** null = no recorded profile (legacy rows or routes without profile selection). */
  profile_id: string | null;
  /** Latest recorded profile name for the bucket; null for the unrecorded group. */
  profile_name: string | null;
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
  average_generation_tps: number | null;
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

/** Which agent family an outbound request is impersonating. */
export type ClientIdentityKind = "codex" | "claude";

/**
 * Where a stored User-Agent came from. `extracted` is a real CLI request seen by
 * the proxy; `version_tracked` is a stored UA whose semver was replaced with the
 * version the package registry reports as latest.
 */
export type ClientIdentitySourceKind = "extracted" | "version_tracked";

export interface ClientIdentityUaState {
  /** Empty means nothing has been observed yet and this source cannot serve. */
  user_agent: string;
  /** Set once the operator edits the value by hand; stops automatic updates. */
  manual: boolean;
  updated_at: string | null;
  /** Last date (YYYY-MM-DD, local) an automatic refresh succeeded. */
  last_success_date: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
}

export interface ClientIdentityKindState {
  extracted: ClientIdentityUaState;
  version_tracked: ClientIdentityUaState;
  /** Operator's choice of which source to serve; falls back when it is empty. */
  preferred: ClientIdentitySourceKind;
  /** The version the registry last reported, and when — subject to the 7-day TTL. */
  remote_version: string | null;
  remote_version_at: string | null;
}

export interface ClientIdentityState {
  enabled: boolean;
  codex: ClientIdentityKindState;
  claude: ClientIdentityKindState;
}

/** One family's resolved outcome, including which source actually won. */
export interface ClientIdentityResolved {
  user_agent: string | null;
  source: ClientIdentitySourceKind | null;
  /** True when `preferred` could not serve because its value is empty. */
  fell_back: boolean;
  remote_version_stale: boolean;
}

/**
 * A stored source plus what it would actually put on the wire — `user_agent` with
 * the registry version applied, or empty when the source cannot serve. The two
 * differ precisely when a version is being tracked, which is the case an operator
 * most needs spelled out rather than inferred.
 */
export interface ClientIdentityUaStatus extends ClientIdentityUaState {
  outbound_user_agent: string;
}

export interface ClientIdentityKindStatus extends ClientIdentityKindState {
  extracted: ClientIdentityUaStatus;
  version_tracked: ClientIdentityUaStatus;
}

export interface ClientIdentityStatus extends ClientIdentityState {
  codex: ClientIdentityKindStatus;
  claude: ClientIdentityKindStatus;
  resolved: {
    codex: ClientIdentityResolved;
    claude: ClientIdentityResolved;
  };
}

export type PrimaryFailoverMode = "auto" | "fixed" | "pinned";

export type HealthSchedulingState =
  | "healthy"
  | "sticky_only"
  | "rate_limited"
  | "cooling"
  | "quarantined";

export type PrimaryFailoverCandidateState = HealthSchedulingState;

export interface PrimaryFailoverModelCooldown {
  model: string;
  until: string;
  reason: string;
}

export interface PrimaryFailoverCandidateHealth {
  candidate_id: string;
  profile_id: string;
  profile_name: string;
  name: string;
  key_id: string | null;
  key_label: string | null;
  active: boolean;
  rotation_opt_out: boolean;
  key_priority: number;
  order: number;
  state: PrimaryFailoverCandidateState;
  in_flight: number;
  /** FIFO admission waiters for this candidate instance. */
  queued?: number;
  /** Per-key admission limits when configured for this candidate. */
  admission?: KeyAdmissionPolicy;
  /** Per-key local rate limit when configured for this candidate. */
  rate_limit?: KeyRateLimitPolicy;
  /** Current window occupancy when the candidate has a local rate limit. */
  rate_limit_usage?: KeyRateLimitUsage;
  sticky_sessions: number;
  successes: number;
  failures: number;
  auth_failures: number;
  quota_failures: number;
  transient_failures: number;
  rate_limit_failures: number;
  empty_stream_failures: number;
  /** ISO wall-clock deadlines; null once expired or never set. */
  cooldown_until: string | null;
  quarantine_until: string | null;
  rate_limit_until: string | null;
  sticky_only_until: string | null;
  last_result_at: string | null;
  last_first_token_ms: number | null;
  model_cooldowns: PrimaryFailoverModelCooldown[];
}

export interface PrimaryFailoverHealth {
  mode: PrimaryFailoverMode;
  auto_schedule: boolean;
  forced_profile_id: string | null;
  forced_profile_name: string | null;
  candidates: PrimaryFailoverCandidateHealth[];
}

export type SchedulingResetScope = "health" | "stickiness";

export type PrimaryFailoverResetScope = SchedulingResetScope;

export type ClaudeSchedulingResetScope = SchedulingResetScope;

export type ClaudeKeySelectionReason =
  | "rotation_opt_out"
  | "session_pin"
  | "priority_fill"
  | "priority_spread"
  | "recovering"
  | "model_not_available";

export type HealthClaudeKeyState = HealthSchedulingState;

export interface HealthClaudeKey {
  key_id: string;
  key_label: string;
  is_direct: boolean;
  priority: number;
  state: HealthClaudeKeyState;
  in_flight: number;
  /** FIFO admission waiters for this key instance. */
  queued?: number;
  /** Per-key admission limits when configured for this key. */
  admission?: KeyAdmissionPolicy;
  /** Per-key local rate limit when configured for this key. */
  rate_limit?: KeyRateLimitPolicy;
  /** Current window occupancy when the key has a local rate limit. */
  rate_limit_usage?: KeyRateLimitUsage;
  sticky_sessions: number;
  successes: number;
  failures: number;
  auth_failures: number;
  quota_failures: number;
  rate_limit_failures: number;
  transient_failures: number;
  /** ISO wall-clock deadlines; null once expired or never set. */
  cooldown_until: string | null;
  quarantine_until: string | null;
  rate_limit_until: string | null;
  sticky_only_until: string | null;
  last_result_at: string | null;
  last_first_token_ms: number | null;
}

export interface HealthClaudeProfile {
  /** null for the runtime default route when no Claude profile is active. */
  profile_id: string | null;
  profile_name: string | null;
  active: boolean;
  key_strategy: PrimaryKeyStrategy;
  rotation_opt_out: boolean;
  sticky_reserve_seconds: number;
  keys: HealthClaudeKey[];
}

export interface HealthClaudeScene {
  scene: ClaudeScene;
  /** Configured scene binding; null when the scene follows the active profile. */
  profile_id: string | null;
  profile_name: string | null;
  model: string | null;
  effective_profile_id: string | null;
  effective_profile_name: string | null;
}

export interface HealthClaudeScheduling {
  active_profile_id: string | null;
  active_profile_name: string | null;
  long_context_bytes: number;
  scenes: HealthClaudeScene[];
  profiles: HealthClaudeProfile[];
}

export interface ClaudeSchedulingResetResult {
  profile_id: string | null;
  key_id: string;
  scope: ClaudeSchedulingResetScope;
  health_reset: boolean;
  stickiness_cleared: number;
}

export interface PrimaryFailoverResetResult {
  candidate_id: string;
  scope: PrimaryFailoverResetScope;
  health_reset: boolean;
  stickiness_cleared: number;
}

export interface PrimaryFailoverForceResult {
  forced_profile_id: string | null;
  forced_profile_name: string | null;
}

export type SchedulingEventScope = "primary" | "claude";

export type SchedulingEventKind =
  | "force_set"
  | "force_cancelled"
  | "force_consumed"
  | "candidate_reset"
  | "key_reset"
  | "state_changed";

/**
 * One bounded scheduling audit record. Names are resolved from the current
 * config when the snapshot is read; no credential value or request body is
 * ever included.
 */
export interface SchedulingEvent {
  /** ISO wall-clock time when the event was recorded. */
  at: string;
  scope: SchedulingEventScope;
  kind: SchedulingEventKind;
  profile_id: string | null;
  profile_name: string | null;
  /** Primary candidate id or Claude key id; null for profile-level force events. */
  target_id: string | null;
  target_label: string | null;
  reset_scope: SchedulingResetScope | null;
  health_reset: boolean | null;
  stickiness_cleared: number | null;
  from_state: HealthSchedulingState | null;
  to_state: HealthSchedulingState | null;
  /** Result category or transition cause; null when not applicable. */
  reason: string | null;
}

export interface HealthSearchFallbackEndpoint {
  provider: "mysearch" | "tavily";
  url: string;
  tool_name: string;
  authorization_env: string;
  /** null when the endpoint needs no bearer token; otherwise whether the process env sets a nonempty value. */
  authorization_configured: boolean | null;
}

export interface HealthSearchFallbackMemoryEntry {
  route: string | null;
  protocol: string | null;
  tool_type: string | null;
  model: string | null;
  host: string | null;
  observed_at: string;
}

export interface HealthSearchFallback {
  configured: boolean;
  on_error: WebSearchFallbackTrigger;
  max_searches: number;
  endpoints: HealthSearchFallbackEndpoint[];
  remembered_unsupported: {
    count: number;
    latest_observed_at: string | null;
    /** Most recent remembered scopes, newest first (bounded). */
    entries: HealthSearchFallbackMemoryEntry[];
  };
}

export interface HealthProcessMemory {
  /** Resident set size of the CompactGate process. */
  rss_bytes: number;
  /** V8 heap in use and the heap currently reserved for the process. */
  heap_used_bytes: number;
  heap_total_bytes: number;
  /** Host memory from os.totalmem()/os.freemem(). */
  system_total_bytes: number;
  system_free_bytes: number;
}

export interface HealthProcessCpu {
  /** Host load averages for 1, 5 and 15 minutes; zeroes where the platform does not report them. */
  load_average: [number, number, number];
  /** Logical CPUs available to the process. */
  cpu_count: number;
  /** Cumulative process CPU time since start. */
  user_ms: number;
  system_ms: number;
}

export interface HealthProcessRuntime {
  pid: number;
  node_version: string;
  started_at: string;
  uptime_ms: number;
  memory: HealthProcessMemory;
  cpu: HealthProcessCpu;
}

export interface HealthResponse {
  status: "ok";
  time: string;
  runtime: HealthProcessRuntime;
  /** Actual bound TCP endpoint; null if no TCP listener is available. */
  listen: string | null;
  logger: LogPersistenceHealth;
  capture: LogCaptureHealth;
  codex: CodexVersionStatus;
  client_identity: ClientIdentityStatus;
  primary_failover: PrimaryFailoverHealth;
  claude_scheduling: HealthClaudeScheduling;
  scheduling_events: SchedulingEvent[];
  search_fallback: HealthSearchFallback;
  primary: {
    status: "configured" | "invalid";
    base_url: string;
    host: string | null;
  } & PublicCredentialState;
  compact: {
    status: "configured" | "invalid";
    base_url: string;
    host: string | null;
    /** Selected for local/Remote V1 compaction. base_url and host are the saved split endpoint. */
    effective_base_url: string;
    effective_host: string | null;
  } & PublicCredentialState;
  claude: {
    primary: {
      status: "configured" | "invalid";
      base_url: string;
      host: string | null;
    } & PublicCredentialState;
    compact: {
      status: "configured" | "invalid";
      base_url: string;
      host: string | null;
    } & PublicCredentialState;
  };
}

export interface StudioSnapshotEvent {
  /** Maintenance changed stored rows/bodies; re-query the applied log filters. */
  logs_invalidated?: boolean;
  config: PublicConfig;
  health: HealthResponse;
  logs: RequestLogEntry[];
  log_page: RequestLogPage;
}

export interface StudioLogEvent {
  entry: RequestLogEntry;
  operation: "insert" | "update";
  codex_status?: CodexVersionStatus;
}

/** A real proxy attempt, not a health verdict or an exclusive session binding. */
export interface StudioKeyActivityEvent {
  scope: ConfigProfileScope;
  profile_id: string | null;
  key_id: string;
  used_at: string;
  config_revision: string;
}

/** Pushed on the Studio event stream whenever the in-flight set changes. */
export interface StudioLiveEvent {
  requests: LiveRequestSnapshotEntry[];
}

/** A proxy request currently being handled (GET /api/live). */
export type LiveRequestPhase = "reading" | "preparing" | "upstream" | "settling";

export interface LiveRequestEntry {
  request_id: string;
  method: string;
  path: string;
  started_at: string;
  route: RouteKind | null;
  profile_id: string | null;
  upstream_host: string | null;
  phase: LiveRequestPhase;
  /** 0 before the first upstream attempt; 2 means the second attempt is in flight. */
  attempt: number;
}

export interface LiveRequestSnapshotEntry extends LiveRequestEntry {
  elapsed_ms: number;
}

/** Token counters reported by the bounded compact capability probe; null when absent. */
export interface CompactCapabilityProbeUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

/** Result of POST /api/compact/capability-probe (one bounded real compaction request). */
export interface CompactCapabilityProbeResult {
  supported: boolean;
  protocol: UpstreamProtocol;
  upstream_status: number | null;
  terminal_event: string | null;
  compaction_item_count: number;
  usage: CompactCapabilityProbeUsage | null;
  failure_reason: string | null;
}
