/**
 * Shared credential-scheduling core for the two key pools (`PrimaryFailoverState`
 * for Codex and `ClaudeKeyPoolState` for Claude).
 *
 * The credential health record, its derived state, the admission + local
 * rate-limit gate and the selection policy — a usable pinned credential first,
 * then the top priority tier per group ranked by rotation order, in-flight load
 * and recent history and drawn by weighted roll across the top-K window, then
 * the earliest-unblocking candidate when everything is blocked — are one state
 * machine. Each pool keeps only what is genuinely its own: which credentials
 * enter the pool (profile scope, model access, rotation opt-out), how a pin is
 * looked up, and its public reason vocabulary. Before the selection policy
 * moved here the scoring existed twice and the Claude pool rolled blindly
 * across ties while the Codex pool already weighed load and history.
 */
import type { KeyAdmissionPolicy, KeyRateLimitPolicy } from "../shared/types.js";
import type { SelectionSkipReason } from "../shared/selection-skip.js";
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

/** Shared skip diagnosis: the local window first, then the health state. */
export function credentialSkipReason(
  health: CredentialHealth | null | undefined,
  rateLimitUntil: number,
  now: number
): SelectionSkipReason | null {
  if (rateLimitUntil > now) return "local_rate_limited";
  const state = credentialHealthState(health, now);
  return state === "healthy" ? null : state;
}

/** Selection inputs for one candidate; each pool's adapter fills these in. */
export interface CredentialCandidate {
  id: string;
  /** Priority tiers only compete inside one group. */
  group: string;
  /** Rotation order; lower ranks higher. */
  order: number;
  priority: number;
  active: boolean;
  /** Elapsed deadline when upstream health blocks lift (including model cooldowns). */
  blockedUntil: number;
  /** Elapsed deadline when the local sliding window has room again. */
  rateLimitUntil: number;
  stickyOnly: boolean;
  health: CredentialHealth | null;
}

export type CredentialSelectionOutcome = "sticky" | "priority" | "recovering";

export interface CredentialSelection {
  candidate: CredentialCandidate;
  outcome: CredentialSelectionOutcome;
}

const TOP_K_SCORE_WINDOW = 100;
/** History only ranks recently observed candidates; hard cooldowns are independent. */
const ERROR_RATE_PENALTY = 60;
/** Keep the top seven scores and all ties at the cutoff, so pool order cannot starve equal keys. */
const TOP_K_CANDIDATES = 7;
/** A result older than this no longer penalizes the score. */
const SCORE_HISTORY_WINDOW_MS = 60 * 1000;
const UNBLOCK_JITTER_MS = 2_000;

export function firstRecoveringCandidate<T extends { order: number }>(
  candidates: T[], blockedUntil: (candidate: T) => number, now: number, random: () => number
): T {
  let best = candidates[0];
  let earliest = Infinity;
  for (const candidate of candidates) {
    const until = blockedUntil(candidate);
    // Spread cooling traffic, but never send it there ahead of an already usable reserve.
    const rank = until > now ? until + Math.round(random() * UNBLOCK_JITTER_MS) : until;
    if (rank < earliest || rank === earliest && candidate.order < best.order) {
      best = candidate;
      earliest = rank;
    }
  }
  return best;
}

/** A candidate can serve when upstream health blocks lifted and its local window has room. */
export function credentialCandidateUsable(
  candidate: Pick<CredentialCandidate, "blockedUntil" | "rateLimitUntil">,
  now: number
): boolean {
  return candidate.blockedUntil <= now && candidate.rateLimitUntil <= now;
}

export function credentialCandidateScore(candidate: CredentialCandidate, now: number): number {
  const health = candidate.health;
  const successes = health?.successes ?? 0;
  const failures = health?.failures ?? 0;
  const total = successes + failures;
  const errorRate = total > 0 ? failures / total : 0;
  const lastFirstTokenMs = health?.lastFirstTokenMs ?? null;
  const latencyPenalty = lastFirstTokenMs === null
    ? 0
    : Math.min(200, Math.round(lastFirstTokenMs / 100));
  // Stale observations must reach zero, including when the top-seven cutoff applies.
  const historyPenalty = health?.lastResultAt != null && now - health.lastResultAt < SCORE_HISTORY_WINDOW_MS
    ? (health.transientFailures * 40) + Math.round(errorRate * ERROR_RATE_PENALTY) + latencyPenalty
    : 0;
  return (
    10_000 -
    candidate.order * 500 -
    (health?.inFlight ?? 0) * 80 -
    historyPenalty +
    (candidate.active ? 1_000 : 0)
  );
}

/**
 * One selection policy for both pools:
 * 1. a usable bound credential (`stickyId`) wins;
 * 2. otherwise the highest priority tier per group is scored and drawn by
 *    weighted roll across the top-K score window;
 * 3. when every candidate is blocked, the one that unblocks earliest (with
 *    jitter) is used so recovery traffic spreads instead of hammering one key.
 */
export function selectCredentialCandidate(
  candidates: CredentialCandidate[],
  options: { stickyId?: string | null; now: number; random: () => number }
): CredentialSelection | null {
  const { stickyId, now, random } = options;
  if (stickyId != null) {
    const sticky = candidates.find((candidate) => candidate.id === stickyId);
    if (sticky && credentialCandidateUsable(sticky, now)) {
      return { candidate: sticky, outcome: "sticky" };
    }
  }
  // Three-zone admission (sub2api's window-cost reserve, mapped onto the
  // traffic we already observe): a key that was rate-limited at least once
  // since its last success and is no longer cooling is "sticky-only" — keep
  // serving the sessions already bound to it, stop taking new ones. A success
  // moves it back into the free zone automatically.
  const eligible = candidates.filter(
    (candidate) => credentialCandidateUsable(candidate, now) && !candidate.stickyOnly
  );
  if (eligible.length === 0) {
    if (candidates.length === 0) return null;
    return {
      candidate: firstRecoveringCandidate(
        candidates,
        (candidate) => Math.max(candidate.blockedUntil, candidate.rateLimitUntil),
        now,
        random
      ),
      outcome: "recovering"
    };
  }
  // Priority is an admission tier, not a score bonus that load penalties can
  // outweigh. Compare only siblings; profile order and existing pins keep
  // their original semantics, and blocked tiers cannot suppress a fallback.
  const priorities = new Map<string, number>();
  for (const candidate of eligible) {
    priorities.set(candidate.group, Math.max(priorities.get(candidate.group) ?? 0, candidate.priority));
  }
  const scored = eligible
    .filter((candidate) => candidate.priority === priorities.get(candidate.group))
    .map((candidate) => ({ candidate, score: credentialCandidateScore(candidate, now) }))
    .sort((left, right) => right.score !== left.score
      ? right.score - left.score
      : left.candidate.order - right.candidate.order);
  const best = scored[0];
  const cutoff = scored[Math.min(TOP_K_CANDIDATES, scored.length) - 1].score;
  const topK = scored.filter((entry) =>
    best.score - entry.score <= TOP_K_SCORE_WINDOW && entry.score >= cutoff);
  return {
    candidate: topK.length <= 1 ? best.candidate : weightedChoice(topK, random),
    outcome: "priority"
  };
}

function weightedChoice(
  candidates: Array<{ candidate: CredentialCandidate; score: number }>,
  random: () => number
): CredentialCandidate {
  const minScore = Math.min(...candidates.map((entry) => entry.score));
  const weights = candidates.map((entry) => Math.max(1, entry.score - minScore + 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let roll = random() * total;
  for (let index = 0; index < candidates.length; index += 1) {
    roll -= weights[index];
    // Strictly negative so an exact boundary roll lands in the next bucket,
    // matching floor(random * total) for equal weights.
    if (roll < 0) {
      return candidates[index].candidate;
    }
  }
  return candidates[candidates.length - 1].candidate;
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
