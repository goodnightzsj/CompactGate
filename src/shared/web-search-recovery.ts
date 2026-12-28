import type {
  LogSearchRecoveryFilter,
  WebSearchRecoveryLog,
  WebSearchRecoveryOutcome,
  WebSearchRecoveryReason
} from "./types.js";

/** User-facing labels for the controlled web_search_recovery reason vocabulary. */
export const WEB_SEARCH_RECOVERY_REASON_LABELS: Record<WebSearchRecoveryReason, string> = {
  unsupported: "原生不支持",
  remembered: "已记忆不支持",
  wire_format: "跨协议",
  native_error: "原生失败",
  always: "始终 MCP"
};

export const WEB_SEARCH_RECOVERY_REASONS = Object.keys(WEB_SEARCH_RECOVERY_REASON_LABELS) as WebSearchRecoveryReason[];

export const WEB_SEARCH_RECOVERY_OUTCOME_LABELS: Record<WebSearchRecoveryOutcome, string> = {
  running: "进行中",
  success: "回退成功",
  failed: "回退失败"
};

export const WEB_SEARCH_RECOVERY_OUTCOMES = Object.keys(WEB_SEARCH_RECOVERY_OUTCOME_LABELS) as WebSearchRecoveryOutcome[];

export const WEB_SEARCH_RECOVERY_PROVIDER_LABELS: Record<"mysearch" | "tavily", string> = {
  mysearch: "MySearch",
  tavily: "Tavily"
};

/** Log filter vocabulary: record presence, fallback outcome, then trigger reason. */
export const LOG_SEARCH_RECOVERY_FILTERS: LogSearchRecoveryFilter[] = ["any", "success", "failed", ...WEB_SEARCH_RECOVERY_REASONS];

export function isWebSearchRecoveryReason(value: unknown): value is WebSearchRecoveryReason {
  return typeof value === "string" && WEB_SEARCH_RECOVERY_REASONS.includes(value as WebSearchRecoveryReason);
}

export function isWebSearchRecoveryOutcome(value: unknown): value is WebSearchRecoveryOutcome {
  return typeof value === "string" && WEB_SEARCH_RECOVERY_OUTCOMES.includes(value as WebSearchRecoveryOutcome);
}

export function isLogSearchRecoveryFilter(value: unknown): value is LogSearchRecoveryFilter {
  return value === "any" || value === "success" || value === "failed" || isWebSearchRecoveryReason(value);
}

export function webSearchRecoveryReasonLabel(reason: WebSearchRecoveryReason): string {
  return WEB_SEARCH_RECOVERY_REASON_LABELS[reason] ?? reason;
}

export function webSearchRecoveryOutcomeLabel(outcome: WebSearchRecoveryOutcome): string {
  return WEB_SEARCH_RECOVERY_OUTCOME_LABELS[outcome] ?? outcome;
}

export function logSearchRecoveryFilterLabel(filter: LogSearchRecoveryFilter): string {
  if (filter === "any") return "已回退";
  if (filter === "success" || filter === "failed") return WEB_SEARCH_RECOVERY_OUTCOME_LABELS[filter];
  return webSearchRecoveryReasonLabel(filter);
}

/** Mirrors the SQL search_recovery filter for live log merges. */
export function matchesWebSearchRecovery(
  recovery: WebSearchRecoveryLog | null | undefined,
  filter: LogSearchRecoveryFilter
): boolean {
  if (!recovery) return false;
  if (!isWebSearchRecoveryReason(recovery.reason) || !isWebSearchRecoveryOutcome(recovery.outcome)) return false;
  if (filter === "any") return true;
  if (filter === "success" || filter === "failed") return recovery.outcome === filter;
  return recovery.reason === filter;
}
