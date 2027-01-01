import { isClaudeScene } from "../shared/claude-scheduling.js";
import { routeProvider } from "../shared/route-meta.js";
import { isStreamOutcome } from "../shared/stream-outcome.js";
import { isRequestResultCategory } from "../shared/result-category.js";
import {
  isWebSearchRecoveryOutcome,
  isWebSearchRecoveryReason,
  WEB_SEARCH_RECOVERY_OUTCOMES,
  WEB_SEARCH_RECOVERY_REASONS
} from "../shared/web-search-recovery.js";
import type {
  ClaudeScene,
  CompactResponseNormalizeReason,
  CompactResponseSyntheticSource,
  CompactionDiagnostics,
  ClientDisconnectPhase,
  LogSearchRecoveryFilter,
  LogStatusKind,
  LogDrilldownFilter,
  ProviderLogCounts,
  ProviderStatePortabilityLog,
  RequestLogEntry,
  RequestResultCategory,
  ResponseModelSource,
  RequestTransport,
  RouteKind,
  StreamOutcome,
  WebSearchRecoveryLog
} from "../shared/types.js";
import { readDecisionTrace } from "./decision-trace.js";
import { effectiveResponseModel } from "./response-model.js";
import { parseCodexClientUserAgent } from "./codex-version.js";
import { readNumber as readNullableNumber } from "./usage-utils.js";
import { isRecord } from "../shared/records.js";
import { MIN_GENERATION_DURATION_MS, readGenerationSample } from "../shared/generation-metrics.js";
import { effectiveLogTotal } from "../shared/usage-total.js";

export { readNullableNumber };

export const LOG_TOKEN_FIELDS = ["input_tokens", "output_tokens", "cached_input_tokens", "cached_output_tokens",
  "cache_read_input_tokens", "cache_creation_input_tokens", "reasoning_tokens", "total_tokens"] as const;

export function readLogUsage(row: Record<string, unknown>) {
  const counters = Object.fromEntries(LOG_TOKEN_FIELDS.map(field => [field, readNullableNumber(row[field])])) as
    Pick<RequestLogEntry, typeof LOG_TOKEN_FIELDS[number]>;
  const usage = { ...counters, additive_cached_input_tokens: readBoolean(row.additive_cached_input_tokens),
    additive_cached_output_tokens: readBoolean(row.additive_cached_output_tokens) };
  // Retain the invalid-value evidence until projection; null alone also means an absent historical counter.
  if (row.total_tokens != null && usage.total_tokens === null ||
    LOG_TOKEN_FIELDS.some(field => Math.abs(Number(row[field])) > Number.MAX_SAFE_INTEGER)) {
    return { ...usage, total_tokens: null };
  }
  const total = readNullableNumber(effectiveLogTotal(usage));
  return total === usage.total_tokens ? usage : { ...usage, stored_total_tokens: usage.total_tokens, total_tokens: total };
}

export interface LogPageOptions {
  route?: RouteKind;
  status?: LogStatusKind;
  host?: string;
  search?: string;
  /** Exact effective response model; null selects the unknown-model group. */
  responseModel?: string | null;
  /** Exact upstream credential label; null selects the unlabeled group. */
  keyName?: string | null;
  /** Minimum request duration in milliseconds; slower or equal rows only. */
  minDurationMs?: number;
  /** Exclusive maximum request duration in milliseconds; strictly faster rows only. */
  maxDurationMs?: number;
  /** Minimum first-token latency in milliseconds; slower or equal rows only. */
  minFirstTokenMs?: number;
  /** Exclusive maximum first-token latency in milliseconds; strictly faster rows only. */
  maxFirstTokenMs?: number;
  /** Minimum post-first-token latency (duration minus first token) in milliseconds; slower or equal rows only. */
  minPostFirstTokenMs?: number;
  /** Exclusive maximum post-first-token latency in milliseconds; strictly faster rows only. */
  maxPostFirstTokenMs?: number;
  /** Minimum generation rate (output tokens per second) from the stored sample; slower or equal rows only. */
  minGenerationTps?: number;
  /** Exclusive maximum generation rate (output tokens per second) from the stored sample; strictly slower rows only. */
  maxGenerationTps?: number;
  /** Exact stream outcome; null selects rows without a recorded outcome. */
  outcome?: StreamOutcome | null;
  /** Exact semantic result category; null selects legacy rows without one. */
  resultCategory?: RequestResultCategory | null;
  /** Exact display endpoint (path without its query string, falling back to endpoint). */
  endpoint?: string;
  /** Exact HTTP status code. */
  statusCode?: number;
  /** Exact trimmed, non-empty error summary. */
  errorSummary?: string;
  /** Search fallback filter: any record, a fallback outcome, or a trigger reason. */
  searchRecovery?: LogSearchRecoveryFilter;
  /** Exact Claude scene recorded for Claude requests. */
  claudeScene?: ClaudeScene;
  /** Exact routing profile id; null selects rows without a recorded profile. */
  profileId?: string | null;
  drilldown?: LogDrilldownFilter;
  limit: number;
  offset: number;
  beforeSequence?: number;
}

/** Columns searched by the log search box, with SQL-side LIKE fragments. */
export const LOG_SEARCH_COLUMNS = [
  "request_id",
  "route",
  "method",
  "path",
  "endpoint",
  "request_type",
  "reasoning_effort",
  "source_model",
  "target_model",
  "response_model",
  "compaction_mode",
  "stream_outcome",
  "result_category",
  "claude_scene",
  "request_summary",
  "upstream_host",
  "key_name",
  "profile_id",
  "profile_name",
  "error_summary",
  "status"
] as const;

export function logStandaloneErrorSql(columnPrefix = ""): string {
  const column = (name: string) => `${columnPrefix}${name}`;
  return `(
    ${column("status")} < 200 OR
    ${column("status")} >= 300 OR
    COALESCE(${column("error_summary")}, '') <> '' OR
    COALESCE(${column("stream_terminal_event")}, '') IN ('response.failed', 'response.incomplete') OR
    (${column("stream_outcome")} IS NOT NULL AND ${column("stream_outcome")} <> 'success')
  )`;
}

export const LOG_STANDALONE_ERROR_SQL = logStandaloneErrorSql();

/** Facet bucket key for a log row: the standalone error rule as 'error'/'normal'. */
export function logStatusSql(columnPrefix = ""): string {
  return `CASE WHEN ${logStandaloneErrorSql(columnPrefix)} THEN 'error' ELSE 'normal' END`;
}

export const LOG_STATUS_SQL = logStatusSql();

export function providerCountsFromRouteCounts(
  counts: Record<"all" | RouteKind, number>
): ProviderLogCounts {
  const providerCounts: ProviderLogCounts = {
    all: counts.all,
    openai: 0,
    claude: 0
  };

  for (const route of ["primary", "compact", "claude"] as const) {
    providerCounts[routeProvider(route)] += counts[route];
  }

  return providerCounts;
}

export const LOG_EFFECTIVE_MODEL_SQL = "CASE WHEN response_model_source = 'target_fallback' THEN target_model ELSE response_model END";

// The client-facing endpoint shared by the stats dimension and the exact log
// filter: the request path without its query string, falling back to the
// stripped endpoint column for legacy rows without a path.
export const LOG_DISPLAY_ENDPOINT_SQL = `COALESCE(
  NULLIF(CASE WHEN instr(path, '?') > 0 THEN substr(path, 1, instr(path, '?') - 1) ELSE path END, ''),
  NULLIF(endpoint, '')
)`;

// Shared by the "错误摘要" stats dimension and the exact log filter so blank
// summaries never form a bucket and whitespace around a message does not split it.
export const LOG_ERROR_SUMMARY_SQL = "NULLIF(TRIM(error_summary), '')";

// Non-negative numeric sample predicates shared by the stats projections, the
// percentile scans and the derived latency expressions.
export const LOG_VALID_DURATION_SQL = "typeof(duration_ms) IN ('integer', 'real') AND duration_ms >= 0";
export const LOG_VALID_FIRST_TOKEN_SQL = "typeof(first_token_ms) IN ('integer', 'real') AND first_token_ms >= 0";

// Total duration minus first-token latency: the post-first-token tail. NULL unless
// both samples are valid non-negative numbers and the first token arrived no later
// than the request finished, so the stats dimensions and exact log filters share
// one definition.
export const LOG_POST_FIRST_TOKEN_MS_SQL = `(CASE
  WHEN ${LOG_VALID_DURATION_SQL}
    AND ${LOG_VALID_FIRST_TOKEN_SQL}
    AND duration_ms >= first_token_ms
  THEN duration_ms - first_token_ms
END)`;

// Generation throughput in output tokens per second, mirroring
// readGenerationSample / generationTokensPerSecond in
// shared/generation-metrics.ts: valid JSON whose first_output_ms is a
// non-negative number, duration_ms reaches MIN_GENERATION_DURATION_MS and
// output_tokens is a non-negative safe integer. json_extract/json_type throw
// on malformed JSON, so json_valid guards them inside CASE, which
// short-circuits; an AND chain does not guarantee evaluation order. Shared by
// the stats aggregation and the exact log speed filter.
const generationField = (path: string) => `json_extract(generation_sample, '${path}')`;
const generationType = (path: string) => `json_type(generation_sample, '${path}')`;
export const LOG_GENERATION_TPS_SQL = `(CASE WHEN json_valid(generation_sample) THEN
  CASE WHEN ${generationType("$.first_output_ms")} IN ('integer', 'real')
      AND ${generationField("$.first_output_ms")} >= 0
      AND ${generationType("$.duration_ms")} IN ('integer', 'real')
      AND ${generationField("$.duration_ms")} >= ${MIN_GENERATION_DURATION_MS}
      AND ${generationType("$.output_tokens")} = 'integer'
      AND ${generationField("$.output_tokens")} >= 0
      AND ${generationField("$.output_tokens")} <= ${Number.MAX_SAFE_INTEGER}
    THEN ${generationField("$.output_tokens")} * 1000.0 / ${generationField("$.duration_ms")}
  END
END)`;

// Search fallback metadata (web_search_recovery), guarded like readWebSearchRecovery:
// malformed JSON or non-object values read as absent. json_extract/json_type throw
// on malformed JSON, so json_valid guards them inside CASE, which short-circuits.
const recoveryField = (path: string) => `json_extract(web_search_recovery, '${path}')`;
const recoveryObjectSql = (expression: string) =>
  `(CASE WHEN json_valid(web_search_recovery) THEN CASE WHEN json_type(web_search_recovery) = 'object' THEN ${expression} END END)`;
export const LOG_WEB_SEARCH_RECOVERY_REASON_SQL = recoveryObjectSql(recoveryField("$.reason"));
export const LOG_WEB_SEARCH_RECOVERY_OUTCOME_SQL = recoveryObjectSql(recoveryField("$.outcome"));
export const LOG_WEB_SEARCH_RECOVERY_VALID_SQL = `(${LOG_WEB_SEARCH_RECOVERY_REASON_SQL} IN (${WEB_SEARCH_RECOVERY_REASONS.map(reason => `'${reason}'`).join(", ")}) AND ${LOG_WEB_SEARCH_RECOVERY_OUTCOME_SQL} IN (${WEB_SEARCH_RECOVERY_OUTCOMES.map(outcome => `'${outcome}'`).join(", ")}))`;

export function buildWhereClause(options: Omit<LogPageOptions, "limit" | "offset">): {
  sql: string;
  params: Array<RouteKind | string | number>;
} {
  const conditions: string[] = [];
  const params: Array<RouteKind | string | number> = [];

  if (options.drilldown) {
    conditions.push("time >= ? AND time < ?");
    params.push(options.drilldown.from, options.drilldown.to);
    const model = options.drilldown.model;
    if (model === null) conditions.push(`(${LOG_EFFECTIVE_MODEL_SQL}) IS NULL`);
    else if (model !== undefined) {
      conditions.push(`(${LOG_EFFECTIVE_MODEL_SQL}) = ?`);
      params.push(model);
    }
  }

  if (options.route) {
    conditions.push("route = ?");
    params.push(options.route);
  }

  if (options.status === "normal") {
    conditions.push(`NOT ${LOG_STANDALONE_ERROR_SQL}`);
  } else if (options.status === "error") {
    conditions.push(LOG_STANDALONE_ERROR_SQL);
  }

  if (options.host) {
    conditions.push("upstream_host = ?");
    params.push(options.host);
  }

  if (options.responseModel !== undefined) {
    if (options.responseModel === null) {
      conditions.push(`(${LOG_EFFECTIVE_MODEL_SQL}) IS NULL`);
    } else {
      conditions.push(`(${LOG_EFFECTIVE_MODEL_SQL}) = ?`);
      params.push(options.responseModel);
    }
  }

  if (options.keyName !== undefined) {
    if (options.keyName === null) {
      conditions.push("key_name IS NULL");
    } else {
      conditions.push("key_name = ?");
      params.push(options.keyName);
    }
  }

  if (options.profileId !== undefined) {
    if (options.profileId === null) {
      conditions.push("profile_id IS NULL");
    } else {
      conditions.push("profile_id = ?");
      params.push(options.profileId);
    }
  }

  if (options.minDurationMs !== undefined) {
    conditions.push("duration_ms >= ?");
    params.push(options.minDurationMs);
  }

  if (options.maxDurationMs !== undefined) {
    conditions.push("duration_ms < ?");
    params.push(options.maxDurationMs);
  }

  if (options.minFirstTokenMs !== undefined) {
    conditions.push("first_token_ms >= ?");
    params.push(options.minFirstTokenMs);
  }

  if (options.maxFirstTokenMs !== undefined) {
    conditions.push("first_token_ms < ?");
    params.push(options.maxFirstTokenMs);
  }

  if (options.minPostFirstTokenMs !== undefined) {
    conditions.push(`${LOG_POST_FIRST_TOKEN_MS_SQL} >= ?`);
    params.push(options.minPostFirstTokenMs);
  }

  if (options.maxPostFirstTokenMs !== undefined) {
    conditions.push(`${LOG_POST_FIRST_TOKEN_MS_SQL} < ?`);
    params.push(options.maxPostFirstTokenMs);
  }

  if (options.minGenerationTps !== undefined) {
    conditions.push(`${LOG_GENERATION_TPS_SQL} >= ?`);
    params.push(options.minGenerationTps);
  }

  if (options.maxGenerationTps !== undefined) {
    conditions.push(`${LOG_GENERATION_TPS_SQL} < ?`);
    params.push(options.maxGenerationTps);
  }

  if (options.outcome !== undefined) {
    if (options.outcome === null) {
      conditions.push("stream_outcome IS NULL");
    } else {
      conditions.push("stream_outcome = ?");
      params.push(options.outcome);
    }
  }

  if (options.resultCategory !== undefined) {
    if (options.resultCategory === null) {
      conditions.push("result_category IS NULL");
    } else {
      conditions.push("result_category = ?");
      params.push(options.resultCategory);
    }
  }

  if (options.endpoint !== undefined) {
    conditions.push(`(${LOG_DISPLAY_ENDPOINT_SQL}) = ?`);
    params.push(options.endpoint);
  }

  if (options.statusCode !== undefined) {
    conditions.push("status = ?");
    params.push(options.statusCode);
  }

  if (options.errorSummary !== undefined) {
    conditions.push(`(${LOG_ERROR_SUMMARY_SQL}) = ?`);
    params.push(options.errorSummary);
  }

  if (options.claudeScene !== undefined) {
    conditions.push("claude_scene = ?");
    params.push(options.claudeScene);
  }

  if (options.searchRecovery !== undefined) {
    // Every branch requires a fully valid record, matching readWebSearchRecovery:
    // a known reason or outcome alone does not make a malformed record visible.
    conditions.push(LOG_WEB_SEARCH_RECOVERY_VALID_SQL);
    if (options.searchRecovery === "success" || options.searchRecovery === "failed") {
      conditions.push(`(${LOG_WEB_SEARCH_RECOVERY_OUTCOME_SQL}) = ?`);
      params.push(options.searchRecovery);
    } else if (options.searchRecovery !== "any") {
      conditions.push(`(${LOG_WEB_SEARCH_RECOVERY_REASON_SQL}) = ?`);
      params.push(options.searchRecovery);
    }
  }

  const keyword = options.search?.trim();
  if (keyword) {
    const like = `%${keyword.replace(/[\\%_]/g, "\\$&")}%`;
    conditions.push(`(${LOG_SEARCH_COLUMNS.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
    params.push(...LOG_SEARCH_COLUMNS.map(() => like));
  }

  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    params
  };
}

export function buildFacetWhereClause(
  options: Pick<LogPageOptions, "route" | "status" | "host">
): {
  sql: string;
  params: Array<RouteKind | string>;
} {
  const conditions: string[] = [];
  const params: Array<RouteKind | string> = [];

  if (options.route) {
    conditions.push("route = ?");
    params.push(options.route);
  }

  if (options.status) {
    conditions.push("log_status = ?");
    params.push(options.status);
  }

  if (options.host) {
    conditions.push("upstream_host = ?");
    params.push(options.host);
  }

  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    params
  };
}

export function rowToLogEntry(row: Record<string, unknown>): RequestLogEntry {
  const responseModel = readNullableString(row.response_model);
  const responseModelSource = readResponseModelSource(row.response_model_source);
  const userAgent = readNullableString(row.user_agent);
  const keyName = readNullableString(row.key_name);
  const entry: RequestLogEntry = {
    sequence: readNullableNumber(row.id) ?? undefined,
    time: String(row.time),
    completed_at: readCompletedAt(row.completed_at, row.time),
    route: normalizeRoute(row.route),
    claude_scene: readClaudeScene(row.claude_scene),
    profile_id: readNullableString(row.profile_id),
    profile_name: readNullableString(row.profile_name),
    compaction_mode: readCompactionMode(row.compaction_mode),
    compaction_detection_source: readCompactionDetectionSource(row.compaction_detection_source),
    method: String(row.method),
    path: String(row.path),
    endpoint: readEndpoint(row.endpoint, String(row.path)),
    request_type: readRequestTransport(row.request_type),
    reasoning_effort: readNullableString(row.reasoning_effort),
    request_summary: readNullableString(row.request_summary),
    incoming_request_body: readNullableString(row.incoming_request_body),
    upstream_request_body: readNullableString(row.upstream_request_body),
    upstream_response_body: readNullableString(row.upstream_response_body),
    client_response_body: readNullableString(row.client_response_body),
    body_status: readBodyStatus(row.body_status),
    compact_response_normalized: readBoolean(row.compact_response_normalized),
    compact_response_normalize_reason: readCompactResponseNormalizeReason(
      row.compact_response_normalize_reason
    ),
    compact_response_synthetic_source: readCompactResponseSyntheticSource(
      row.compact_response_synthetic_source
    ),
    compaction_diagnostics: readCompactionDiagnostics(row.compaction_diagnostics),
    source_model: readNullableString(row.source_model),
    target_model: readNullableString(row.target_model),
    response_model: responseModel,
    response_model_source: responseModelSource,
    effective_response_model: effectiveResponseModel(
      responseModel,
      readNullableString(row.target_model),
      responseModelSource
    ),
    codex_client: parseCodexClientUserAgent(userAgent),
    status: readNullableNumber(row.status) ?? 0,
    upstream_status: readNullableNumber(row.upstream_status),
    stream_terminal_event: readNullableString(row.stream_terminal_event),
    client_disconnect_phase: readClientDisconnectPhase(row.client_disconnect_phase),
    stream_outcome: readStreamOutcome(row.stream_outcome),
    result_category: readRequestResultCategory(row.result_category),
    stream_oversized_event_count: readNullableNumber(row.stream_oversized_event_count) ?? 0,
    upstream_response_truncated: readBoolean(row.upstream_response_truncated),
    duration_ms: readNullableNumber(row.duration_ms) ?? 0,
    first_token_ms: readNullableNumber(row.first_token_ms),
    generation_sample: readStoredGenerationSample(row.generation_sample),
    ...readLogUsage(row),
    upstream_host: String(row.upstream_host),
    user_agent: userAgent,
    key_name: keyName,
    request_id: String(row.request_id),
    error_summary: readNullableString(row.error_summary),
    provider_state_portability: readProviderStatePortability(row.provider_state_portability),
    web_search_recovery: readWebSearchRecovery(row.web_search_recovery),
    decision_trace: readDecisionTrace(row.decision_trace),
    capture_path: readNullableString(row.capture_path),
    capture_status: readCaptureStatus(row.capture_status)
  };
  return entry;
}

/** Single-row request lookup result; duplicate `request_id` rows surface as `multiple`. */
export type SingleRowLookup<T> =
  | { status: "found"; row: T }
  | { status: "not_found" }
  | { status: "multiple" };

export function lookupSingleRow<T>(rows: T[]): SingleRowLookup<T> {
  if (rows.length === 0) return { status: "not_found" };
  if (rows.length > 1) return { status: "multiple" };
  return { status: "found", row: rows[0] };
}

export function stripLogEntryBodies(entry: RequestLogEntry): RequestLogEntry {
  return {
    ...entry,
    incoming_request_body: null,
    upstream_request_body: null,
    upstream_response_body: null,
    client_response_body: null
  };
}

function readStoredGenerationSample(value: unknown): RequestLogEntry["generation_sample"] {
  if (typeof value !== "string") return null;
  try {
    return readGenerationSample(JSON.parse(value));
  } catch {
    return null;
  }
}

function readClaudeScene(value: unknown): ClaudeScene | null {
  return isClaudeScene(value) ? value : null;
}

export function normalizeLogStatus(value: unknown): LogStatusKind {
  return value === "error" ? "error" : "normal";
}

function readClientDisconnectPhase(value: unknown): ClientDisconnectPhase {
  return value === "before_headers" || value === "before_terminal" || value === "after_terminal"
    ? value
    : "none";
}

function readStreamOutcome(value: unknown): StreamOutcome | null {
  return isStreamOutcome(value) ? value : null;
}

function readRequestResultCategory(value: unknown): RequestResultCategory | null {
  return isRequestResultCategory(value) ? value : null;
}

function readResponseModelSource(value: unknown): ResponseModelSource {
  return value === "upstream" || value === "target_fallback" ? value : "unavailable";
}

function readCompactionDiagnostics(value: unknown): CompactionDiagnostics | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as Partial<CompactionDiagnostics>;
    const requestItemCount = parsed.request_item_count;
    const requestTriggerCount = parsed.request_trigger_count;
    const responseItemCount = parsed.response_item_count;
    if (
      (typeof parsed.implementation === "string" || parsed.implementation === null) &&
      typeof requestItemCount === "number" && Number.isInteger(requestItemCount) &&
      typeof requestTriggerCount === "number" && Number.isInteger(requestTriggerCount) &&
      typeof responseItemCount === "number" && Number.isInteger(responseItemCount)
    ) {
      return {
        implementation: parsed.implementation ?? null,
        request_item_count: Math.max(0, requestItemCount),
        request_trigger_count: Math.max(0, requestTriggerCount),
        response_item_count: Math.max(0, responseItemCount)
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function normalizeRoute(value: unknown): RouteKind {
  if (value === "compact" || value === "claude") {
    return value;
  }

  return "primary";
}

export function readCount(row: unknown): number {
  return isRecord(row) ? readNullableNumber(row.count) ?? 0 : 0;
}

/** Safe integer count; bigints outside the safe range and non-integers throw. */
export function readNumber(value: unknown): number {
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new RangeError("Log statistics exceed the safe integer range.");
    }
    value = Number(value);
  }
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError("Log statistics exceed the safe integer range.");
  }
  return readNullableNumber(value) ?? 0;
}

export function readCaptureStatus(value: unknown): RequestLogEntry["capture_status"] {
  return value === "pending" || value === "present" || value === "purged" || value === "none"
    ? value
    : "none";
}

export function readBodyStatus(value: unknown): RequestLogEntry["body_status"] {
  return value === "present" || value === "purged" ? value : "none";
}


function readNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readProviderStatePortability(value: unknown): ProviderStatePortabilityLog | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      !isRecord(parsed) ||
      ![
        "not_applicable",
        "disabled",
        "observed",
        "recovery",
        "unknown_source",
        "same_domain",
        "migration"
      ].includes(String(parsed.decision)) ||
      !Array.isArray(parsed.attempts) ||
      !isRecord(parsed.stateful_item_counts)
    ) {
      return null;
    }
    return parsed as unknown as ProviderStatePortabilityLog;
  } catch {
    return null;
  }
}

function readWebSearchRecovery(value: unknown): WebSearchRecoveryLog | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!isRecord(parsed)) return null;
    const { reason, native_status, native_error, providers, searches, model_rounds, outcome } = parsed;
    if (
      !isWebSearchRecoveryReason(reason) ||
      (native_status !== null && (typeof native_status !== "number" ||
        !Number.isInteger(native_status) || native_status < 100 || native_status > 599)) ||
      (native_error !== undefined && (typeof native_error !== "string" || native_error.length === 0 || native_error.length > 240)) ||
      !Array.isArray(providers) || !providers.every(provider => provider === "mysearch" || provider === "tavily") ||
      typeof searches !== "number" || !Number.isSafeInteger(searches) || searches < 0 ||
      typeof model_rounds !== "number" || !Number.isSafeInteger(model_rounds) || model_rounds < 0 ||
      !isWebSearchRecoveryOutcome(outcome)
    ) return null;
    return { reason, native_status, ...(native_error !== undefined ? { native_error } : {}), providers, searches, model_rounds, outcome };
  } catch {
    return null;
  }
}

function readBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function readCompletedAt(value: unknown, fallback: unknown): string {
  const completedAt = readNullableString(value);
  return completedAt ?? String(fallback);
}

function readRequestTransport(value: unknown): RequestTransport {
  return value === "stream" ? "stream" : "http";
}

function readCompactResponseNormalizeReason(
  value: unknown
): CompactResponseNormalizeReason | null {
  return value === "malformed_json" ||
    value === "missing_response_compaction_object" ||
    value === "missing_compaction_output"
    ? value
    : null;
}

function readCompactResponseSyntheticSource(
  value: unknown
): CompactResponseSyntheticSource | null {
  return value === "upstream_response" || value === "request_input" ? value : null;
}

function readCompactionMode(value: unknown): RequestLogEntry["compaction_mode"] {
  return value === "local" || value === "remote_v1" || value === "remote_v2" ? value : null;
}

function readCompactionDetectionSource(
  value: unknown
): RequestLogEntry["compaction_detection_source"] {
  return value === "path" ||
    value === "input" ||
    value === "body_metadata" ||
    value === "header_metadata"
    ? value
    : null;
}

function readEndpoint(value: unknown, pathValue: string): string {
  // Show the endpoint as the client sent it, /v1 prefix included. The stored
  // endpoint column keeps its stripped form because request-shape checks in
  // usage-request.ts compare against it.
  const pathname = pathValue.split("?")[0] ?? "";
  if (pathname.length > 0) {
    return pathname;
  }

  return typeof value === "string" && value.length > 0 ? value : "/";
}
