/** Saved, runtime and public configuration shapes, including route previews. */
import type {
  ClaudeKeySelectionReason, ClaudeModelMap, ClaudeScene, ClaudeSceneMap, CompactModelMode,
  CompactUpstreamMode, ConfigProfileScope, CredentialScope, CredentialSource, OAuthAccountStatus,
  OpenAiCompactionMode, OpenAiRequestDetectionSource, PrimaryReasoningEffort,
  PrimaryStatePortabilityMode, ProtocolTranslationMode, RouteKind, RouteUrlPresetKind,
  UpstreamProtocol
} from "./types-core.js";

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
