import type { StreamOutcome } from "./types.js";

/** User-facing labels for the controlled stream_outcome vocabulary. */
export const STREAM_OUTCOME_LABELS: Record<StreamOutcome, string> = {
  success: "成功",
  upstream_http_error: "上游 HTTP 错误",
  upstream_stream_error: "上游流错误",
  upstream_stream_incomplete: "上游流未完成",
  client_cancel: "客户端取消",
  client_cancel_after_terminal: "终态后取消",
  timeout: "超时",
  upstream_request_error: "上游请求错误"
};

export const STREAM_OUTCOMES = Object.keys(STREAM_OUTCOME_LABELS) as StreamOutcome[];

export function isStreamOutcome(value: unknown): value is StreamOutcome {
  return typeof value === "string" && STREAM_OUTCOMES.includes(value as StreamOutcome);
}

/** Label for a stored outcome; null/unknown rows read as unrecorded. */
export function streamOutcomeLabel(outcome: StreamOutcome | null | undefined): string {
  return outcome == null ? "未记录结果" : STREAM_OUTCOME_LABELS[outcome] ?? "未记录结果";
}
