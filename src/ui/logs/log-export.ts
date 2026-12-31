import type { ClaudeScene, LogDrilldownFilter, LogSearchRecoveryFilter, LogStatusKind, RequestLogEntry, RequestLogPage, RequestResultCategory, RouteKind, StreamOutcome } from "../../shared/types.js";
import { buildLogDiagnosticsBundle, type LogDiagnosticsBundle } from "./log-diagnostics.js";
import { csvDocument, downloadCsv } from "../shared/csv.js";

/** Hard cap for "export all matching rows"; protects the browser and the server. */
export const LOG_EXPORT_ALL_MAX_ROWS = 2000;
export const LOG_EXPORT_ALL_PAGE_SIZE = 200;

export interface LogExportCollection {
  entries: RequestLogEntry[];
  /** True when the row cap stopped paging before the server reported the end. */
  truncated: boolean;
  /** Matching rows reported by the server for the current filters. */
  total: number;
}

/**
 * Walks the existing log cursor (`next_before_sequence`) newest-first until the
 * server reports no older rows or `maxRows` is reached. Reading by cursor means
 * rows inserted while exporting neither duplicate nor skip older matches.
 */
export async function collectLogPages(
  fetchPage: (beforeSequence: number | undefined) => Promise<RequestLogPage>,
  options: { maxRows?: number; onProgress?: (loaded: number) => void } = {}
): Promise<LogExportCollection> {
  const maxRows = options.maxRows ?? LOG_EXPORT_ALL_MAX_ROWS;
  const entries: RequestLogEntry[] = [];
  let beforeSequence: number | undefined;
  let total = 0;
  let truncated = false;
  for (;;) {
    const page = await fetchPage(beforeSequence);
    total = page.total;
    entries.push(...page.logs);
    options.onProgress?.(entries.length);
    if (entries.length >= maxRows) {
      truncated = entries.length > maxRows || page.has_more;
      entries.length = Math.min(entries.length, maxRows);
      break;
    }
    const next = page.next_before_sequence;
    if (!page.has_more || typeof next !== "number" || page.logs.length === 0) {
      if (page.has_more) truncated = true;
      break;
    }
    // A cursor that does not move backwards would loop forever on a broken page.
    if (beforeSequence !== undefined && next >= beforeSequence) {
      truncated = true;
      break;
    }
    beforeSequence = next;
  }
  return { entries, truncated, total };
}

/** Filters active on the logs page when the export was requested. */
export interface LogExportFilters {
  route: "all" | RouteKind;
  status: "all" | LogStatusKind;
  host: string | null;
  search: string;
  responseModel?: string | null;
  keyName?: string | null;
  profileId?: string | null;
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
  drilldown?: LogDrilldownFilter;
}

/**
 * Shareable export of the loaded log window. Each entry goes through the same
 * diagnostics whitelist as "复制诊断摘要", so bodies, headers, user agents, key
 * labels, capture paths and free-form upstream errors never reach the file.
 */
export interface LogExportDocument {
  version: 1;
  exported_at: string;
  filters: LogExportFilters;
  count: number;
  entries: LogDiagnosticsBundle[];
}

export function buildLogExportDocument(
  entries: RequestLogEntry[],
  filters: LogExportFilters,
  now: Date = new Date()
): LogExportDocument {
  return {
    version: 1,
    exported_at: now.toISOString(),
    filters: { ...filters },
    count: entries.length,
    entries: entries.map((entry) => buildLogDiagnosticsBundle(entry, now))
  };
}

export function serializeLogExport(
  entries: RequestLogEntry[],
  filters: LogExportFilters,
  now: Date = new Date()
): string {
  return JSON.stringify(buildLogExportDocument(entries, filters, now), null, 2);
}

export function logExportFilename(now: Date = new Date()): string {
  return `compactgate-logs-${now.toISOString().replace(/[:.]/g, "-")}.json`;
}

/** Flat CSV columns mirror the diagnostics whitelist; free-form and sensitive fields stay out. */
export const LOG_CSV_HEADER = [
  "request_id",
  "time",
  "completed_at",
  "method",
  "path",
  "endpoint",
  "route",
  "compaction_mode",
  "compaction_detection_source",
  "request_type",
  "status",
  "upstream_status",
  "stream_outcome",
  "result_category",
  "stream_terminal_event",
  "client_disconnect_phase",
  "duration_ms",
  "first_token_ms",
  "source_model",
  "target_model",
  "response_model",
  "response_model_source",
  "effective_response_model",
  "upstream_host",
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cached_output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "reasoning_tokens",
  "total_tokens"
] as const;

/** Whitelisted CSV export of the loaded window; uses the same bundle fields as JSON. */
export function serializeLogCsv(entries: RequestLogEntry[], now: Date = new Date()): string {
  const rows = entries.map((entry) => {
    const bundle = buildLogDiagnosticsBundle(entry, now);
    return [
      bundle.request.request_id,
      bundle.request.time,
      bundle.request.completed_at,
      bundle.request.method,
      bundle.request.path,
      bundle.request.endpoint,
      bundle.request.route,
      bundle.request.compaction_mode,
      bundle.request.compaction_detection_source,
      bundle.request.request_type,
      bundle.request.status,
      bundle.request.upstream_status,
      bundle.request.stream_outcome,
      bundle.request.result_category,
      bundle.request.stream_terminal_event,
      bundle.request.client_disconnect_phase,
      bundle.request.duration_ms,
      bundle.request.first_token_ms,
      bundle.models.source,
      bundle.models.target,
      bundle.models.response,
      bundle.models.response_source,
      bundle.models.effective_response_model,
      bundle.upstream_host,
      bundle.usage.input_tokens,
      bundle.usage.output_tokens,
      bundle.usage.cached_input_tokens,
      bundle.usage.cached_output_tokens,
      bundle.usage.cache_read_input_tokens,
      bundle.usage.cache_creation_input_tokens,
      bundle.usage.reasoning_tokens,
      bundle.usage.total_tokens
    ];
  });
  return csvDocument(LOG_CSV_HEADER, rows);
}

export function logCsvFilename(now: Date = new Date()): string {
  return `compactgate-logs-${now.toISOString().replace(/[:.]/g, "-")}.csv`;
}

/** Downloads the whitelisted CSV export for the currently loaded entries. */
export function downloadLogCsv(entries: RequestLogEntry[], now: Date = new Date()): void {
  downloadCsv(logCsvFilename(now), serializeLogCsv(entries, now));
}

/** Downloads the whitelisted diagnostics export for the currently loaded entries. */
export function downloadLogExport(
  entries: RequestLogEntry[],
  filters: LogExportFilters,
  now: Date = new Date()
): void {
  const blob = new Blob([serializeLogExport(entries, filters, now)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = logExportFilename(now);
  anchor.click();
  URL.revokeObjectURL(url);
}
