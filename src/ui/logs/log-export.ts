import type { ClaudeScene, LogDrilldownFilter, LogSearchRecoveryFilter, LogStatusKind, RequestLogEntry, RouteKind, StreamOutcome } from "../../shared/types.js";
import { buildLogDiagnosticsBundle, type LogDiagnosticsBundle } from "./log-diagnostics.js";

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
