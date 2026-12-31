/** Health, scheduling, client identity and Studio live-event shapes. */
import type {
  ClaudeScene, CodexVersionStatus, ConfigProfileScope, RouteKind, UpstreamProtocol
} from "./types-core.js";
import type {
  KeyAdmissionPolicy, KeyRateLimitPolicy, KeyRateLimitUsage, PrimaryKeyStrategy, PublicConfig,
  PublicCredentialState, WebSearchFallbackTrigger
} from "./types-config.js";
import type {
  LogCaptureHealth, LogPersistenceHealth, RequestLogEntry, RequestLogPage
} from "./types-logs.js";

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
