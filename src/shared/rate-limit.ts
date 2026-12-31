import type { KeyRateLimitPolicy } from "./types.js";

export const MAX_RATE_LIMIT_REQUESTS = 100_000;
export const MIN_RATE_LIMIT_WINDOW_MS = 1_000;
export const MAX_RATE_LIMIT_WINDOW_MS = 3_600_000;

export const DEFAULT_RATE_LIMIT_POLICY: KeyRateLimitPolicy = {
  max_requests: 60,
  window_ms: 60_000
};
