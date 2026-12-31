import type { RequestLogEntry } from "../../shared/types.js";

/**
 * Whitelisted, shareable diagnostics bundle for one request. It carries
 * identifiers, routing decisions, model mapping, token counters and fixed
 * reason codes — never bodies, headers, user agents, key labels, capture
 * paths or free-form upstream error text. Built from explicit fields rather
 * than spreading the log entry so a new column cannot leak by default.
 */
export interface LogDiagnosticsBundle {
  version: 1;
  generated_at: string;
  request: {
    request_id: string;
    time: string;
    completed_at: string;
    method: string;
    path: string;
    endpoint: string;
    route: RequestLogEntry["route"];
    compaction_mode: RequestLogEntry["compaction_mode"];
    compaction_detection_source: RequestLogEntry["compaction_detection_source"];
    request_type: RequestLogEntry["request_type"];
    status: number;
    upstream_status: number | null;
    stream_outcome: RequestLogEntry["stream_outcome"];
    result_category: RequestLogEntry["result_category"];
    stream_terminal_event: string | null;
    client_disconnect_phase: RequestLogEntry["client_disconnect_phase"];
    duration_ms: number;
    first_token_ms: number | null;
  };
  models: {
    source: string | null;
    target: string | null;
    response: string | null;
    response_source: RequestLogEntry["response_model_source"];
    effective_response_model: string | null;
  };
  usage: {
    input_tokens: number | null;
    output_tokens: number | null;
    cached_input_tokens: number | null;
    cached_output_tokens: number | null;
    cache_read_input_tokens: number | null;
    cache_creation_input_tokens: number | null;
    reasoning_tokens: number | null;
    total_tokens: number | null;
  };
  generation: RequestLogEntry["generation_sample"];
  upstream_host: string;
  decision_trace: RequestLogEntry["decision_trace"];
  compaction: {
    normalized: boolean;
    normalize_reason: RequestLogEntry["compact_response_normalize_reason"];
    synthetic_source: RequestLogEntry["compact_response_synthetic_source"];
    diagnostics: RequestLogEntry["compaction_diagnostics"];
  } | null;
  provider_state_portability: RequestLogEntry["provider_state_portability"];
  web_search_recovery: RequestLogEntry["web_search_recovery"];
}

export function buildLogDiagnosticsBundle(
  entry: RequestLogEntry,
  now: Date = new Date()
): LogDiagnosticsBundle {
  const hasCompaction = entry.compaction_mode !== null && entry.compaction_mode !== undefined ||
    entry.compact_response_normalized ||
    entry.compaction_diagnostics !== null && entry.compaction_diagnostics !== undefined;
  return {
    version: 1,
    generated_at: now.toISOString(),
    request: {
      request_id: entry.request_id,
      time: entry.time,
      completed_at: entry.completed_at,
      method: entry.method,
      path: entry.path,
      endpoint: entry.endpoint,
      route: entry.route,
      compaction_mode: entry.compaction_mode ?? null,
      compaction_detection_source: entry.compaction_detection_source ?? null,
      request_type: entry.request_type,
      status: entry.status,
      upstream_status: entry.upstream_status ?? null,
      stream_outcome: entry.stream_outcome ?? null,
      result_category: entry.result_category ?? null,
      stream_terminal_event: entry.stream_terminal_event ?? null,
      client_disconnect_phase: entry.client_disconnect_phase ?? "none",
      duration_ms: entry.duration_ms,
      first_token_ms: entry.first_token_ms
    },
    models: {
      source: entry.source_model,
      target: entry.target_model,
      response: entry.response_model ?? null,
      response_source: entry.response_model_source ?? "unavailable",
      effective_response_model: entry.effective_response_model ?? null
    },
    usage: {
      input_tokens: entry.input_tokens,
      output_tokens: entry.output_tokens,
      cached_input_tokens: entry.cached_input_tokens,
      cached_output_tokens: entry.cached_output_tokens,
      cache_read_input_tokens: entry.cache_read_input_tokens,
      cache_creation_input_tokens: entry.cache_creation_input_tokens,
      reasoning_tokens: entry.reasoning_tokens,
      total_tokens: entry.total_tokens
    },
    generation: entry.generation_sample ?? null,
    upstream_host: entry.upstream_host,
    decision_trace: entry.decision_trace ?? null,
    compaction: hasCompaction
      ? {
          normalized: entry.compact_response_normalized,
          normalize_reason: entry.compact_response_normalize_reason ?? null,
          synthetic_source: entry.compact_response_synthetic_source ?? null,
          diagnostics: entry.compaction_diagnostics ?? null
        }
      : null,
    provider_state_portability: entry.provider_state_portability ?? null,
    web_search_recovery: entry.web_search_recovery ?? null
  };
}

export function serializeLogDiagnostics(entry: RequestLogEntry): string {
  return JSON.stringify(buildLogDiagnosticsBundle(entry), null, 2);
}
