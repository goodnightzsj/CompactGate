import type { KeyAdmissionPolicy } from "../shared/types.js";
import type { AdmissionErrorCode } from "./admission-queue.js";
import type { DecisionTraceCollector } from "./decision-trace.js";

export interface AdmissionTraceKey {
  id: string | null;
  label: string | null;
  policy: KeyAdmissionPolicy;
}

function keyLabel(key: AdmissionTraceKey): string {
  return key.label || key.id || "密钥";
}

export function traceAdmissionWaiting(trace: DecisionTraceCollector, key: AdmissionTraceKey): void {
  trace.add("credential", "admission_waiting",
    `等待密钥 ${keyLabel(key)} 准入（并发 ${key.policy.max_in_flight}，等待上限 ${key.policy.max_pending}）`, {
      key_id: key.id,
      key_label: key.label,
      max_in_flight: key.policy.max_in_flight,
      max_pending: key.policy.max_pending,
      max_wait_ms: key.policy.max_wait_ms
    });
}

export function traceAdmissionAdmitted(trace: DecisionTraceCollector, key: AdmissionTraceKey, waitMs: number): void {
  trace.add("credential", "admission_admitted",
    `获得密钥 ${keyLabel(key)} 准入（等待 ${waitMs}ms）`, {
      key_id: key.id,
      key_label: key.label,
      wait_ms: waitMs
    });
}

export function traceAdmissionStale(trace: DecisionTraceCollector, key: AdmissionTraceKey, waitMs: number): void {
  trace.add("credential", "admission_stale",
    `密钥 ${keyLabel(key)} 配置或健康已变化，重新选择（等待 ${waitMs}ms）`, {
      key_id: key.id,
      key_label: key.label,
      wait_ms: waitMs
    });
}

export function traceAdmissionRejected(
  trace: DecisionTraceCollector,
  key: AdmissionTraceKey,
  error: { code: AdmissionErrorCode; status: number | undefined },
  waitMs: number
): void {
  trace.add("credential", "admission_rejected",
    `准入拒绝 ${keyLabel(key)}：${error.code}（等待 ${waitMs}ms）`, {
      key_id: key.id,
      key_label: key.label,
      code: error.code,
      status: error.status ?? null,
      wait_ms: waitMs
    });
}
