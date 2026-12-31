/**
 * Why a candidate was hard-excluded from automatic selection. One vocabulary
 * for the Codex primary pool, the Claude key pool, route previews and the
 * decision timeline — the labels below cover every code.
 */
export type SelectionSkipReason =
  | "local_rate_limited"
  | "model_access"
  | "rotation_opt_out"
  | "cooling"
  | "quarantined"
  | "rate_limited"
  | "sticky_only"
  | "model_cooldown";

/** Human-readable labels for selection skip reason codes shared by logs and previews. */
export const SELECTION_SKIP_REASON_LABELS: Readonly<Record<SelectionSkipReason, string>> = {
  local_rate_limited: "本地限流已满",
  model_access: "模型访问拒绝",
  rotation_opt_out: "退出轮转固定",
  cooling: "冷却中",
  quarantined: "隔离中",
  rate_limited: "上游限流",
  sticky_only: "粘性保留",
  model_cooldown: "模型冷却"
};

export function selectionSkipReasonLabel(reason: string): string {
  return (SELECTION_SKIP_REASON_LABELS as Readonly<Record<string, string>>)[reason] ?? reason;
}

/** Format the trace detail string `label:reason, ...` for display. */
export function formatSkippedTraceDetail(value: string): string {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const index = item.lastIndexOf(":");
      if (index <= 0) return item;
      return `${item.slice(0, index)}（${selectionSkipReasonLabel(item.slice(index + 1))}）`;
    })
    .join("、");
}
