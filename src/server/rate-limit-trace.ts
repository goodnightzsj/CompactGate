import type { DecisionTraceCollector } from "./decision-trace.js";
import type { KeyRateLimitError } from "./rate-limit.js";

export interface RateLimitTraceKey {
  id: string | null;
  label: string | null;
}

function keyLabel(key: RateLimitTraceKey): string {
  return key.label || key.id || "密钥";
}

export function traceRateLimitRejected(
  trace: DecisionTraceCollector,
  key: RateLimitTraceKey,
  error: KeyRateLimitError
): void {
  trace.add(
    "credential",
    "rate_limit_rejected",
    `本地速率限制拒绝 ${keyLabel(key)}：每 ${error.policy.window_ms}ms 最多 ${error.policy.max_requests} 次（重试 ${error.retryAfterMs}ms）`,
    {
      key_id: key.id,
      key_label: key.label,
      max_requests: error.policy.max_requests,
      window_ms: error.policy.window_ms,
      retry_after_ms: error.retryAfterMs
    }
  );
}
