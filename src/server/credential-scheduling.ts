/**
 * Shared credential-scheduling core for the two key pools (`PrimaryFailoverState`
 * for Codex and `ClaudeKeyPoolState` for Claude).
 *
 * Both pools keep their own selection policy — profile scoring and session pins
 * on one side, fill_first/spread order on the other — but the credential health
 * record, its derived state and the admission + local rate-limit gate are one
 * state machine. Before this module the same 14 fields, the same five-state
 * derivation, the same eight skip-reason codes and the same gate wiring existed
 * twice and every scheduling feature (admission, local rate limits, skip
 * diagnostics) had to be implemented in both copies. They live here once.
 */
import type { KeyAdmissionPolicy, KeyRateLimitPolicy } from "../shared/types.js";
import {
  AdmissionGate,
  type AdmissionAcquireOptions,
  type AdmissionOutcome
} from "./admission-queue.js";
import { KeyRateLimiter, type KeyRateLimitStatus } from "./rate-limit.js";

/** Per-credential health record shared by both pools. Deadlines are elapsed-clock. */
export interface CredentialHealth {
  version: number;
  inFlight: number;
  successes: number;
  failures: number;
  authFailures: number;
  quotaFailures: number;
  rateLimitFailures: number;
  transientFailures: number;
  quarantineUntil: number;
  rateLimitUntil: number;
  cooldownUntil: number;
  /** End of the sticky-only zone: rate-limited recently, still serving bound sessions. */
  stickyOnlyUntil: number;
  lastResultAt: number | null;
  lastFirstTokenMs: number | null;
}

export type CredentialHealthState = "healthy" | "quarantined" | "cooling" | "rate_limited" | "sticky_only";

export function createCredentialHealth(): CredentialHealth {
  return {
    version: 0,
    inFlight: 0,
    successes: 0,
    failures: 0,
    authFailures: 0,
    quotaFailures: 0,
    rateLimitFailures: 0,
    transientFailures: 0,
    quarantineUntil: 0,
    rateLimitUntil: 0,
    cooldownUntil: 0,
    stickyOnlyUntil: 0,
    lastResultAt: null,
    lastFirstTokenMs: null
  };
}

/** Derived state in the single precedence order both pools report: quarantine first. */
export function credentialHealthState(
  health: CredentialHealth | null | undefined,
  now: number
): CredentialHealthState {
  if (!health) return "healthy";
  if (health.quarantineUntil > now) return "quarantined";
  if (health.cooldownUntil > now) return "cooling";
  if (health.rateLimitUntil > now) return "rate_limited";
  if (health.stickyOnlyUntil > now) return "sticky_only";
  return "healthy";
}

/**
 * Admission gate + local sliding-window rate limiter for one pool. Keyed by the
 * pool's own health-record instance object, so a replaced credential never
 * inherits the old instance's queue or window. `epoch` advances on every config
 * invalidation so queued waiters can tell their preview is stale.
 */
export class CredentialGate {
  private readonly admission = new AdmissionGate();
  private readonly rateLimiter: KeyRateLimiter;
  private currentEpoch = 0;

  constructor(elapsedNow: () => number) {
    this.rateLimiter = new KeyRateLimiter(elapsedNow);
  }

  get epoch(): number {
    return this.currentEpoch;
  }

  /** Wake queued waiters after a config change so they re-preview fresh config. */
  invalidate(): void {
    this.currentEpoch += 1;
    this.admission.wakeAll();
  }

  /** Wake queued waiters whose candidate set changed, without bumping the epoch. */
  wake(): void {
    this.admission.wakeAll();
  }

  /** Stop admitting new work and reject queued waiters; active requests keep running. */
  close(): void {
    this.admission.close();
  }

  pending(instance: object): number {
    return this.admission.pending(instance);
  }

  notify(instance: object): void {
    this.admission.notify(instance);
  }

  acquire<T>(
    instance: object,
    policy: KeyAdmissionPolicy,
    options: AdmissionAcquireOptions<T>
  ): Promise<AdmissionOutcome<T>> {
    return this.admission.acquire(instance, policy, options);
  }

  retryAfterMs(instance: object | null | undefined, policy: KeyRateLimitPolicy, now: number): number {
    return this.rateLimiter.retryAfterMs(instance, policy, now);
  }

  consume(instance: object, policy: KeyRateLimitPolicy, label: string, now?: number): void {
    this.rateLimiter.consume(instance, policy, label, now);
  }

  status(instance: object | null | undefined, policy: KeyRateLimitPolicy, now: number): KeyRateLimitStatus {
    return this.rateLimiter.status(instance, policy, now);
  }
}
