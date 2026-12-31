/** Shared primitives, enums and protocol vocabularies used across config, logs and health. */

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

export type ClaudeKeySelectionReason =
  | "rotation_opt_out"
  | "session_pin"
  | "priority_fill"
  | "priority_spread"
  | "recovering"
  | "model_not_available";
