import type { KeyRateLimitPolicy } from "../shared/types.js";
import { ConfigError } from "./config-internals.js";

/** Local per-key rate-limit rejection; never sent upstream and never charged to health. */
export class KeyRateLimitError extends ConfigError {
  readonly code = "rate_limit_exceeded";
  readonly retryAfterMs: number;
  readonly policy: KeyRateLimitPolicy;

  constructor(label: string, policy: KeyRateLimitPolicy, retryAfterMs: number) {
    const waitMs = Math.max(1, Math.ceil(retryAfterMs));
    super(
      `Key "${label}" exceeded local rate limit (${policy.max_requests} requests per ${policy.window_ms}ms); retry in ${waitMs}ms.`,
      429
    );
    this.name = "KeyRateLimitError";
    this.retryAfterMs = waitMs;
    this.policy = policy;
  }

  get type(): "rate_limit_error" {
    return "rate_limit_error";
  }

  get retryAfterSeconds(): number {
    return Math.max(1, Math.ceil(this.retryAfterMs / 1000));
  }
}

export interface KeyRateLimitStatus {
  used: number;
  remaining: number;
  /** Elapsed-clock deadline when the oldest counted request leaves the window. */
  resetAt: number;
}

/**
 * In-process sliding-window request limiter keyed by a candidate instance object
 * (the pool health record or the runtime key instance). Timestamps are consumed
 * synchronously so concurrent reservations cannot exceed `max_requests`.
 */
export class KeyRateLimiter {
  private readonly buckets = new WeakMap<object, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  consume(instance: object, policy: KeyRateLimitPolicy, label: string, now = this.now()): void {
    const timestamps = this.active(instance, policy, now);
    if (timestamps.length >= policy.max_requests) {
      const oldest = timestamps[0] ?? now;
      throw new KeyRateLimitError(label, policy, oldest + policy.window_ms - now);
    }
    timestamps.push(now);
    this.buckets.set(instance, timestamps);
  }

  /** Non-consuming check: milliseconds until capacity returns, or 0 when available. */
  retryAfterMs(instance: object | null | undefined, policy: KeyRateLimitPolicy, now = this.now()): number {
    if (!instance) return 0;
    const timestamps = this.active(instance, policy, now);
    if (timestamps.length < policy.max_requests) return 0;
    const oldest = timestamps[0] ?? now;
    return Math.max(1, oldest + policy.window_ms - now);
  }

  /** Read-only window occupancy for health snapshots; prunes expired timestamps. */
  status(instance: object | null | undefined, policy: KeyRateLimitPolicy, now = this.now()): KeyRateLimitStatus {
    const timestamps = instance ? this.active(instance, policy, now) : [];
    const used = timestamps.length;
    return {
      used,
      remaining: Math.max(0, policy.max_requests - used),
      resetAt: used > 0 ? timestamps[0] + policy.window_ms : 0
    };
  }

  private active(instance: object, policy: KeyRateLimitPolicy, now: number): number[] {
    const timestamps = this.buckets.get(instance) ?? [];
    const cutoff = now - policy.window_ms;
    let drop = 0;
    while (drop < timestamps.length && timestamps[drop] <= cutoff) drop += 1;
    if (drop > 0) timestamps.splice(0, drop);
    return timestamps;
  }
}
