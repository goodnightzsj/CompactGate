import type { KeyRateLimitPolicy } from "../../shared/types.js";
import type { RateLimitFormState } from "./types.js";

export function rateLimitFromPolicy(policy: KeyRateLimitPolicy | undefined): RateLimitFormState | null {
  return policy ? { maxRequests: policy.max_requests, windowMs: policy.window_ms } : null;
}

export function rateLimitToPolicy(form: RateLimitFormState | null | undefined): KeyRateLimitPolicy | null {
  if (!form) return null;
  const value = (input: number | "") => (input === "" || Number.isNaN(input) ? Number.NaN : input);
  return {
    max_requests: value(form.maxRequests),
    window_ms: value(form.windowMs)
  };
}

export function rateLimitPolicyKey(form: RateLimitFormState | null | undefined): string {
  const policy = rateLimitToPolicy(form);
  return policy ? JSON.stringify(policy) : "";
}
