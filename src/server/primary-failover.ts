import type {
  CompactGateConfig,
  PrimaryFailoverCandidateState,
  PrimaryFailoverHealth,
  PrimaryFailoverMode,
  PrimaryFailoverResetScope,
  SchedulingEvent
} from "../shared/types.js";
import { AdmissionGate } from "./admission-queue.js";
import { KeyRateLimiter, KeyRateLimitError } from "./rate-limit.js";
import {
  candidateSignatures,
  codexPrimaryCandidates
} from "./primary-failover-candidates.js";
import { enabledApiKeyPool } from "./credentials.js";
import {
  modelAccessDeniedError,
  ModelAccessDeniedError,
  routeModelAccessLayer
} from "./model-access.js";
import type { ModelAccessLayer } from "../shared/model-access.js";
import { normalizeRequestContext } from "./primary-failover-context.js";
import { deriveOpenAiModel } from "./routing.js";
import {
  classifyPrimaryRouteResult,
  isReconnectLikePrimaryFailure,
  rateLimitCooldownMs
} from "./primary-failover-result.js";
import {
  firstRecoveringCandidate,
  PrimaryProfileHealthStore,
  type ProfileHealth
} from "./primary-failover-health.js";
import { PrimaryStickinessStore } from "./primary-failover-stickiness.js";
import { SchedulingEventBuffer } from "./scheduling-events.js";
import type {
  PrimaryCandidate,
  PrimaryRouteRequestContext,
  PrimaryRouteResult,
  PrimaryRouteSelection,
  PrimarySelectionReason,
  PrimarySelectionSkip,
  PrimarySelectionSkipReason
} from "./primary-failover-types.js";

export { primaryRouteRequestContextFromBody } from "./primary-failover-context.js";
export { classifyPrimaryRouteResult } from "./primary-failover-result.js";
export type {
  PrimaryRouteRequestContext,
  PrimaryRouteResult,
  PrimaryRouteSelection,
  PrimarySelectionReason
} from "./primary-failover-types.js";

const FAILOVER_FAILURE_THRESHOLD = 11;
const TRANSIENT_COOLDOWN_MS = 60 * 1000;
const TRANSIENT_COOLDOWN_MAX_MS = 5 * 60 * 1000;
const ACCOUNT_QUARANTINE_MS = 30 * 60 * 1000;
const MODEL_DISABLE_MS = 12 * 60 * 60 * 1000;
const TOP_K_SCORE_WINDOW = 100;
/** History only ranks recently observed candidates; hard cooldowns are independent. */
const ERROR_RATE_PENALTY = 60;
/** Keep the top seven scores and all ties at the cutoff, so pool order cannot starve equal keys. */
const TOP_K_CANDIDATES = 7;

interface ScoredCandidate {
  candidate: PrimaryCandidate;
  score: number;
}

interface PrimaryFailoverOptions {
  /** Test clock; production keeps cooldown and affinity time sources separate. */
  now?: () => number;
  random?: () => number;
  maxStickyEntries?: number;
  maxModelCooldownEntries?: number;
}

export class PrimaryFailoverState {
  private signatures = new Map<string, string>();
  private generation = 0;
  private forcedProfileId: string | null = null;
  private readonly health: PrimaryProfileHealthStore;
  private readonly reservations = new WeakMap<PrimaryRouteSelection, {
    health: ProfileHealth;
    owners: ReturnType<PrimaryStickinessStore["captureOwners"]>;
  } | null>();
  private readonly stickiness: PrimaryStickinessStore;
  private readonly admission = new AdmissionGate();
  private readonly rateLimiter: KeyRateLimiter;
  private admissionEpoch = 0;
  private readonly runtimeAdmission = new Map<string, { inFlight: number }>();
  private readonly runtimeReservations = new WeakMap<PrimaryRouteSelection, { instance: { inFlight: number } }>();
  private readonly eventBuffer = new SchedulingEventBuffer();
  private readonly now: () => number;
  private readonly elapsedNow: () => number;
  private readonly random: () => number;

  constructor(options: PrimaryFailoverOptions = {}) {
    this.now = options.now ?? Date.now;
    this.elapsedNow = options.now ?? (() => performance.now());
    this.rateLimiter = new KeyRateLimiter(() => this.elapsedNow());
    this.random = options.random ?? Math.random;
    this.health = new PrimaryProfileHealthStore(options.maxModelCooldownEntries);
    this.stickiness = new PrimaryStickinessStore(options.maxStickyEntries);
  }

  /**
   * Wait for the selected candidate's per-key admission slot and reserve it.
   * Returns `"stale"` when config/health changed while queued so the caller
   * re-previews instead of sending to a removed or replaced credential.
   */
  async admitSelection(
    selection: PrimaryRouteSelection,
    rememberRequestStickiness: boolean,
    options: { signal?: AbortSignal; remainingMs: number }
  ): Promise<"acquired" | "stale"> {
    const candidateId = selection.candidateId ?? selection.profileId;
    if (!candidateId) {
      if (!selection.keyAdmission) {
        this.reserveSelection(selection, rememberRequestStickiness);
        return "acquired";
      }
      const instance = this.runtimeAdmissionInstance(selection.keyId ?? "");
      if (selection.keyRateLimit) {
        const waitMs = this.rateLimiter.retryAfterMs(instance, selection.keyRateLimit, this.elapsedNow());
        if (waitMs > 0) {
          throw new KeyRateLimitError(
            selection.keyLabel || selection.keyId || "runtime",
            selection.keyRateLimit,
            waitMs
          );
        }
      }
      const epoch = this.admissionEpoch;
      const isCurrent = () => this.admissionEpoch === epoch;
      const outcome = await this.admission.acquire(instance, selection.keyAdmission, {
        active: () => instance.inFlight,
        isCurrent,
        tryReserve: () => {
          if (!isCurrent()) return null;
          if (selection.keyRateLimit) {
            this.rateLimiter.consume(instance, selection.keyRateLimit, selection.keyLabel || selection.keyId || "runtime");
          }
          instance.inFlight += 1;
          this.runtimeReservations.set(selection, { instance });
          return true;
        },
        signal: options.signal,
        remainingMs: options.remainingMs,
        label: selection.keyLabel || selection.keyId || "runtime"
      });
      return outcome.status === "acquired" ? "acquired" : "stale";
    }
    if (!selection.keyAdmission) {
      this.reserveSelection(selection, rememberRequestStickiness);
      return "acquired";
    }
    const health = this.health.get(candidateId);
    if (!health || selection.generation !== this.generation) {
      return "stale";
    }
    if (selection.keyRateLimit) {
      const waitMs = this.rateLimiter.retryAfterMs(health, selection.keyRateLimit, this.elapsedNow());
      if (waitMs > 0) {
        throw new KeyRateLimitError(
          selection.keyLabel || selection.keyId || selection.profileName || candidateId,
          selection.keyRateLimit,
          waitMs
        );
      }
    }
    const epoch = this.admissionEpoch;
    const isCurrent = () =>
      selection.generation === this.generation &&
      this.admissionEpoch === epoch &&
      this.health.get(candidateId) === health;
    const outcome = await this.admission.acquire(health, selection.keyAdmission, {
      active: () => health.inFlight,
      isCurrent,
      tryReserve: () => {
        if (!isCurrent()) return null;
        this.reserveSelection(selection, rememberRequestStickiness);
        return true;
      },
      signal: options.signal,
      remainingMs: options.remainingMs,
      label: selection.keyLabel || selection.keyId || selection.profileName || candidateId
    });
    return outcome.status === "acquired" ? "acquired" : "stale";
  }

  /** Wake queued waiters after a config change so they re-preview fresh config. */
  invalidateAdmission(): void {
    this.admissionEpoch += 1;
    this.admission.wakeAll();
  }

  /** Stop admitting new work and reject queued waiters; active requests keep running. */
  closeAdmission(): void {
    this.admission.close();
  }

  pendingAdmission(candidateId: string): number {
    const health = this.health.get(candidateId);
    return health ? this.admission.pending(health) : 0;
  }

  reserveSelection(
    selection: PrimaryRouteSelection,
    rememberRequestStickiness: boolean
  ): void {
    // Health and stickiness are keyed by the composite candidate id — that is
    // the whole point of the key pool: one key's in-flight load and cooldowns
    // must not bleed into its siblings'.
    const candidateId = selection.candidateId ?? selection.profileId;
    if (!candidateId) {
      if (selection.keyRateLimit) {
        this.rateLimiter.consume(
          this.runtimeAdmissionInstance(selection.keyId ?? ""),
          selection.keyRateLimit,
          selection.keyLabel || selection.keyId || "runtime"
        );
      }
      return;
    }

    const health = this.health.get(candidateId);
    if (!health || selection.generation !== this.generation) {
      throw new Error("Cannot reserve a stale primary route selection.");
    }
    if (this.reservations.has(selection)) throw new Error("Primary route selection was already reserved.");
    if (selection.keyRateLimit) {
      this.rateLimiter.consume(
        health,
        selection.keyRateLimit,
        selection.keyLabel || selection.keyId || selection.profileName || candidateId
      );
    }

    if (
      this.forcedProfileId !== null &&
      (candidateId === this.forcedProfileId || selection.profileId === this.forcedProfileId)
    ) {
      this.eventBuffer.record({
        at: this.now(),
        scope: "primary",
        kind: "force_consumed",
        profileId: this.forcedProfileId,
        targetId: candidateId
      });
      this.forcedProfileId = null;
    }
    health.inFlight += 1;
    if (rememberRequestStickiness) {
      this.stickiness.rememberRequest(selection.context, candidateId, this.now());
    }
    this.reservations.set(selection, { health, owners: this.stickiness.captureOwners(selection.context) });
  }

  recordResult(
    selection: PrimaryRouteSelection,
    resultOrStatus: PrimaryRouteResult | number | null,
    maybeErrorSummary?: string | null
  ): void {
    const runtimeReserved = this.runtimeReservations.get(selection);
    if (runtimeReserved) {
      runtimeReserved.instance.inFlight = Math.max(0, runtimeReserved.instance.inFlight - 1);
      this.runtimeReservations.delete(selection);
      this.admission.notify(runtimeReserved.instance);
    }
    const candidateId = selection.candidateId ?? selection.profileId;
    if (!candidateId) {
      return;
    }

    const result = typeof resultOrStatus === "number"
      ? {
          status: resultOrStatus,
          errorSummary: maybeErrorSummary ?? null
        }
      : resultOrStatus;
    const reserved = this.reservations.get(selection);
    if (reserved === null) return;
    if (reserved) {
      // Release the original instance once, including across unrelated edits.
      // A same-id credential replacement may already own a different instance.
      reserved.health.inFlight = Math.max(0, reserved.health.inFlight - 1);
      this.reservations.set(selection, null);
      this.admission.notify(reserved.health);
    }
    // Local preparation and cache replays release load, not upstream health.
    if (result === null) return;
    const health = this.health.get(candidateId);
    if (!health || (reserved && reserved.health !== health) || selection.generation !== this.generation) {
      return;
    }

    const now = this.elapsedNow();
    const previousState = candidateHealthState(health, now);
    const model = deriveOpenAiModel(selection.context.model, selection.config, selection.context.modelRoute);
    const category = classifyPrimaryRouteResult(result, selection.context, model);
    if (category !== "client_cancel" && category !== "request_shape") health.lastResultAt = now;
    const countsAsProfileFailure =
      category !== "success" && category !== "request_shape" && category !== "client_cancel";
    if (countsAsProfileFailure) {
      health.failures += 1;
    }

    switch (category) {
      case "success":
        health.successes += 1;
        health.lastFirstTokenMs = result.firstTokenMs ?? health.lastFirstTokenMs;
        // Another success cannot invalidate recovery evidence; a newer failure can.
        if (selection.healthFailures === health.failures) {
          health.authFailures = 0;
          health.quotaFailures = 0;
          health.transientFailures = 0;
          health.emptyStreamFailures = 0;
          health.rateLimitFailures = 0;
          health.modelIncompatibleFailuresByModel.delete(model ?? "");
          health.cooldownUntil = 0;
          health.rateLimitUntil = 0;
          // A success is direct proof the profile works again, which is exactly
          // the evidence the long blocks should yield to. Without this, topping
          // up a quota or an upstream fixing its model catalog leaves the
          // profile shut out for the rest of the 30 minute / 12 hour window,
          // because only a credential change resets health otherwise. A success
          // also ends the sticky-only zone: the cap is clearly clear.
          health.quarantineUntil = 0;
          health.stickyOnlyUntil = 0;
          if (model) {
            health.modelCooldowns.delete(model);
          }
          health.version += 1;
        }
        this.stickiness.rememberResponse(selection, result, this.now(), candidateId,
          selection.healthFailures === health.failures, reserved?.owners);
        break;
      case "auth":
      case "quota": {
        if (category === "auth") {
          health.authFailures += 1;
        } else {
          health.quotaFailures += 1;
        }
        health.transientFailures = 0;
        health.emptyStreamFailures = 0;
        // An auth or quota verdict is self-describing — the upstream states the
        // credential or its balance is no good, not maybe. An 11-failure window
        // burned eleven doomed requests per dead key; every mature pool rotates
        // on the first one. Ambiguous classes below keep their window.
        health.quarantineUntil = Math.max(health.quarantineUntil, now + ACCOUNT_QUARANTINE_MS);
        health.version += 1;
        break;
      }
      case "rate_limit": {
        health.rateLimitFailures += 1;
        // Every 429 cools the key per Retry-After (or the backoff when the
        // header is absent or malformed). Treating a 429 as never-disable is the
        // other half of the one-api lesson: quota exhaustion is a cooldown, not
        // a verdict on the credential.
        const cooldownFailureCount = Math.max(1, health.rateLimitFailures);
        health.rateLimitUntil = Math.max(
          health.rateLimitUntil,
          now + rateLimitCooldownMs(result.responseHeaders, cooldownFailureCount, Date.now())
        );
        const reserveMs = (selection.config.primary.sticky_reserve_seconds ?? 0) * 1000;
        if (reserveMs > 0) {
          // Once the cooldown itself expires the key still stays sticky-only
          // for the reserve window — the upstream only said "try me later", not
          // "I am whole again". A success ends the zone earlier.
          health.stickyOnlyUntil = Math.max(
            health.stickyOnlyUntil,
            health.rateLimitUntil + reserveMs
          );
        }
        health.version += 1;
        break;
      }
      case "transient": {
        health.transientFailures += 1;
        if (isReconnectLikePrimaryFailure(result.status, result.errorSummary)) {
          health.emptyStreamFailures += 1;
        }
        const shouldCooldown =
          health.transientFailures >= FAILOVER_FAILURE_THRESHOLD &&
          (
            !isReconnectLikePrimaryFailure(result.status, result.errorSummary) ||
            health.emptyStreamFailures >= FAILOVER_FAILURE_THRESHOLD
          );
        if (shouldCooldown) {
          const multiplier = Math.max(1, health.transientFailures - FAILOVER_FAILURE_THRESHOLD + 1);
          health.cooldownUntil = Math.max(
            health.cooldownUntil,
            now + Math.min(TRANSIENT_COOLDOWN_MAX_MS, TRANSIENT_COOLDOWN_MS * multiplier)
          );
        }
        health.version += 1;
        break;
      }
      case "model_incompatible": {
        const modelFailureKey = model ?? "";
        const modelFailures = (health.modelIncompatibleFailuresByModel.get(modelFailureKey) ?? 0) + 1;
        health.modelIncompatibleFailuresByModel.set(modelFailureKey, modelFailures);
        // Bounded like every other per-model map in this state. Keyed by the
        // client-supplied model string, this was the one map with neither a size
        // cap nor an expiry: entries leave only by reaching the threshold or by a
        // non-stale success for that model, so a client sending varying
        // model names against an upstream that answers "model not found" grew it
        // for the process's lifetime.
        this.health.enforceModelFailureBound(health);
        if (modelFailures >= FAILOVER_FAILURE_THRESHOLD) {
          if (model) {
            this.health.rememberModelCooldown(health, model, {
              until: now + MODEL_DISABLE_MS,
              reason: result.errorSummary ?? `HTTP ${result.status}`
            });
          } else {
            health.cooldownUntil = Math.max(health.cooldownUntil, now + TRANSIENT_COOLDOWN_MS);
          }
          health.modelIncompatibleFailuresByModel.delete(modelFailureKey);
        }
        health.version += 1;
        break;
      }
      case "request_shape":
      case "client_cancel":
        break;
    }
    const nextState = candidateHealthState(health, now);
    if (nextState !== previousState) {
      this.eventBuffer.record({
        at: this.now(),
        scope: "primary",
        kind: "state_changed",
        profileId: selection.profileId,
        targetId: candidateId,
        fromState: previousState,
        toState: nextState,
        reason: category
      });
    }
  }

  /** The legacy method name returns a candidate ID, not a public profile ID. */
  boundProfileId(context: PrimaryRouteRequestContext): string | null {
    const now = this.elapsedNow();
    this.cleanupExpiredState(now);
    return this.stickiness.findProfileId(normalizeRequestContext(context));
  }

  /**
   * Applying a codex profile means "move everyone onto it", so dropping the
   * existing pins is intended. Only do it for a profile that can actually be
   * selected — a profile with no `primary` block is never a candidate, and
   * clearing every session's pin for one that can never win costs them all a
   * prompt cache for nothing. The target is the profile, so any of its keys
   * satisfies the force; the first one in failover order wins.
   */
  forceNextProfileSelection(config: CompactGateConfig, profileId: string): boolean {
    const isCandidate = codexPrimaryCandidates(config)
      .some((candidate) => candidate.profileId === profileId);
    if (!isCandidate) {
      return false;
    }

    this.generation += 1;
    this.stickiness.clear();
    this.forcedProfileId = profileId;
    this.eventBuffer.record({
      at: this.now(),
      scope: "primary",
      kind: "force_set",
      profileId
    });
    return true;
  }

  /** Drops a pending forced selection without touching health or pins. */
  clearForcedProfileSelection(): boolean {
    if (this.forcedProfileId === null) {
      return false;
    }
    this.eventBuffer.record({
      at: this.now(),
      scope: "primary",
      kind: "force_cancelled",
      profileId: this.forcedProfileId
    });
    this.forcedProfileId = null;
    return true;
  }

  /**
   * Operator reset for one current candidate: `health` clears its failure
   * counters, cooldowns and model cooldowns in place (in-flight stays intact),
   * while `stickiness` drops its session/continuation/compaction pins. Returns
   * null when the candidate is not part of the current scheduling set.
   */
  resetCandidate(
    config: CompactGateConfig,
    candidateId: string,
    scope: PrimaryFailoverResetScope
  ): { health_reset: boolean; stickiness_cleared: number } | null {
    const candidate = codexPrimaryCandidates(config).find((item) => item.id === candidateId);
    if (!candidate) {
      return null;
    }
    const result = scope === "health"
      ? { health_reset: this.health.reset(candidate.id), stickiness_cleared: 0 }
      : { health_reset: false, stickiness_cleared: this.stickiness.forgetProfiles(new Set([candidate.id])) };
    this.eventBuffer.record({
      at: this.now(),
      scope: "primary",
      kind: "candidate_reset",
      profileId: candidate.profileId,
      targetId: candidate.id,
      resetScope: scope,
      healthReset: result.health_reset,
      stickinessCleared: result.stickiness_cleared
    });
    return result;
  }

  /** Newest-first bounded scheduling audit trail for the health snapshot. */
  schedulingEvents(config: CompactGateConfig): SchedulingEvent[] {
    const profileNames = new Map(
      (config.profile_scopes?.codex?.profiles ?? []).map((profile) => [profile.id, profile.name])
    );
    const candidateNames = new Map(codexPrimaryCandidates(config).map((candidate) => [candidate.id, candidate.name]));
    return this.eventBuffer.snapshot((record) => ({
      profileName: record.profileId ? profileNames.get(record.profileId) ?? null : null,
      targetLabel: record.targetId ? candidateNames.get(record.targetId) ?? record.targetId : null
    }));
  }

  /**
   * Read-only scheduling view for the health page. Unlike `preview`, it never
   * reconciles candidates, bumps the generation, or clears a stale forced
   * profile; elapsed-clock deadlines are translated to wall-clock ISO at the
   * snapshot instant.
   */
  snapshot(config: CompactGateConfig): PrimaryFailoverHealth {
    const candidates = codexPrimaryCandidates(config);
    const elapsed = this.elapsedNow();
    const wall = this.now();
    const toWall = (value: number) => new Date(wall + (value - elapsed)).toISOString();
    const future = (value: number) => value > elapsed ? toWall(value) : null;
    const stickyCounts = this.stickiness.activeCounts(wall);
    const profileNames = new Map(
      (config.profile_scopes?.codex?.profiles ?? []).map((profile) => [profile.id, profile.name])
    );
    const forced = this.forcedProfileId
      ? candidates.find((candidate) => candidate.profileId === this.forcedProfileId) ?? null
      : null;
    const autoSchedule = config.primary_failover.auto_schedule;
    const mode: PrimaryFailoverMode = forced
      ? "pinned"
      : !autoSchedule || candidates.some((candidate) => candidate.active && candidate.rotationOptOut)
        ? "fixed"
        : "auto";
    return {
      mode,
      auto_schedule: autoSchedule,
      forced_profile_id: forced ? forced.profileId : null,
      forced_profile_name: forced ? profileNames.get(forced.profileId) ?? forced.name : null,
      candidates: candidates.map((candidate) => {
        const health = this.health.get(candidate.id);
        const rateLimitUsage = candidate.keyRateLimit
          ? this.rateLimiter.status(health, candidate.keyRateLimit, elapsed)
          : null;
        const modelCooldowns = health
          ? [...health.modelCooldowns.entries()]
              .filter(([, cooldown]) => cooldown.until > elapsed)
              .sort((left, right) => left[1].until - right[1].until)
              .map(([model, cooldown]) => ({
                model,
                until: toWall(cooldown.until),
                reason: cooldown.reason
              }))
          : [];
        return {
          candidate_id: candidate.id,
          profile_id: candidate.profileId,
          profile_name: profileNames.get(candidate.profileId) ?? candidate.name,
          name: candidate.name,
          key_id: candidate.keyId,
          key_label: candidate.keyLabel,
          active: candidate.active,
          rotation_opt_out: candidate.rotationOptOut,
          key_priority: candidate.keyPriority,
          order: candidate.order,
          state: candidateHealthState(health, elapsed),
          in_flight: health?.inFlight ?? 0,
          ...(health && this.admission.pending(health) > 0 ? { queued: this.admission.pending(health) } : {}),
          ...(candidate.keyAdmission ? { admission: { ...candidate.keyAdmission } } : {}),
          ...(candidate.keyRateLimit ? { rate_limit: { ...candidate.keyRateLimit } } : {}),
          ...(candidate.keyRateLimit && rateLimitUsage ? {
            rate_limit_usage: {
              used: rateLimitUsage.used,
              remaining: rateLimitUsage.remaining,
              reset_at: future(rateLimitUsage.resetAt)
            }
          } : {}),
          sticky_sessions: stickyCounts.get(candidate.id) ?? 0,
          successes: health?.successes ?? 0,
          failures: health?.failures ?? 0,
          auth_failures: health?.authFailures ?? 0,
          quota_failures: health?.quotaFailures ?? 0,
          transient_failures: health?.transientFailures ?? 0,
          rate_limit_failures: health?.rateLimitFailures ?? 0,
          empty_stream_failures: health?.emptyStreamFailures ?? 0,
          cooldown_until: future(health?.cooldownUntil ?? 0),
          quarantine_until: future(health?.quarantineUntil ?? 0),
          rate_limit_until: future(health?.rateLimitUntil ?? 0),
          sticky_only_until: future(health?.stickyOnlyUntil ?? 0),
          last_result_at: health?.lastResultAt != null ? toWall(health.lastResultAt) : null,
          last_first_token_ms: health?.lastFirstTokenMs ?? null,
          model_cooldowns: modelCooldowns
        };
      })
    };
  }

  preview(
    config: CompactGateConfig,
    context: PrimaryRouteRequestContext = {},
    candidates = codexPrimaryCandidates(config)
  ): PrimaryRouteSelection {
    const normalizedContext = normalizeRequestContext(context);
    const signatures = candidateSignatures(candidates);
    const changedProfileIds = new Set<string>();
    const removedProfileIds = new Set<string>();
    for (const [profileId, signature] of signatures) {
      const previous = this.signatures.get(profileId);
      if (previous !== undefined && previous !== signature) {
        changedProfileIds.add(profileId);
      }
    }
    for (const profileId of this.signatures.keys()) {
      if (!signatures.has(profileId)) {
        removedProfileIds.add(profileId);
      }
    }
    this.signatures = signatures;
    if (changedProfileIds.size > 0 || removedProfileIds.size > 0) {
      // The generation moves for everyone: an in-flight selection was computed
      // against the old candidate set, so its result can no longer be attributed
      // safely. Only the profiles that actually changed lose their health record
      // and their pins.
      //
      // Removals bump it too. Relying on "the health record is gone, so
      // `recordResult` no-ops" held only while the id stayed gone: disabling a
      // key drops it from the candidate list, re-enabling it re-adds an id that
      // `this.signatures` no longer knows, so `previous === undefined` and it is
      // never counted as *changed* either. With no bump on either edit, a request
      // still open across both had a generation matching the rebuilt record, and
      // its verdict landed on the fresh one as if earned there.
      this.generation += 1;
      this.health.forgetProfiles(changedProfileIds);
      this.stickiness.forgetProfiles(changedProfileIds);
      this.admission.wakeAll();
    }
    if (removedProfileIds.size > 0) {
      // `reconcile` drops a deleted profile's health, but its pins would
      // otherwise sit in the sticky maps until their 30 minute / 2 hour TTL,
      // occupying LRU slots and evicting live pins.
      this.stickiness.forgetProfiles(removedProfileIds);
    }

    this.health.reconcile(candidates);

    const forcedCandidate = this.forcedProfileId
      ? candidates
          .filter((candidate) => candidate.profileId === this.forcedProfileId)
          .sort((left, right) => left.order - right.order)[0] ?? null
      : null;
    if (this.forcedProfileId && !forcedCandidate) {
      this.eventBuffer.record({
        at: this.now(),
        scope: "primary",
        kind: "force_cancelled",
        profileId: this.forcedProfileId
      });
      this.forcedProfileId = null;
    }
    if (candidates.length === 0) {
      const runtimeDenial = this.runtimeModelAccessDenial(config, normalizedContext);
      if (runtimeDenial) {
        return this.modelAccessDeniedSelection({
          config,
          profileId: null,
          keyId: null,
          keyLabel: null,
          candidateId: null,
          profileName: null
        }, normalizedContext, runtimeDenial);
      }
      const topKey = enabledApiKeyPool(config.primary)[0];
      const runtimeKey = topKey && (topKey.admission || topKey.rate_limit) ? topKey : undefined;
      return {
        config,
        profileId: null,
        keyId: runtimeKey?.id ?? null,
        keyLabel: runtimeKey ? runtimeKey.label || null : null,
        candidateId: null,
        profileName: null,
        generation: this.generation,
        healthVersion: 0,
        healthFailures: 0,
        context: normalizedContext,
        reason: "empty",
        ...(runtimeKey?.admission ? { keyAdmission: runtimeKey.admission } : {}),
        ...(runtimeKey?.rate_limit ? { keyRateLimit: runtimeKey.rate_limit } : {})
      };
    }
    // Applying an opted-out profile pins the route until the operator changes
    // it again, including new sessions and process restarts. The one-shot force
    // above only overrides old stickiness/health; it is not the saved choice.
    let selected: PrimaryCandidate;
    let reason: PrimarySelectionReason;
    let skipped: PrimarySelectionSkip[] = [];
    if (forcedCandidate) {
      const denial = this.candidateModelAccessDenial(forcedCandidate, normalizedContext);
      if (denial) {
        return this.modelAccessDeniedSelection(selectionBase(forcedCandidate), normalizedContext, denial);
      }
      selected = forcedCandidate;
      reason = "forced_profile";
    } else if (!config.primary_failover.auto_schedule || candidates.some(candidate => candidate.active && candidate.rotationOptOut)) {
      const fixed = candidates.find(candidate => candidate.active) ?? candidates[0];
      const denial = this.candidateModelAccessDenial(fixed, normalizedContext);
      if (denial) {
        return this.modelAccessDeniedSelection(selectionBase(fixed), normalizedContext, denial);
      }
      selected = fixed;
      reason = "fixed_active";
    } else {
      const now = this.elapsedNow();
      this.cleanupExpiredState(now);
      // A pin is a binding, not a hint: when its candidate is excluded by the
      // local model policy, report the conflict instead of silently moving the
      // conversation to another account.
      const pinnedProfileId = this.stickiness.findProfileId(normalizedContext);
      if (pinnedProfileId) {
        const pinned = candidates.find(candidate => candidate.id === pinnedProfileId);
        const denial = pinned
          ? this.candidateModelAccessDenial(pinned, normalizedContext, `pinned candidate "${pinned.name}"`)
          : null;
        if (pinned && denial) {
          return this.modelAccessDeniedSelection(selectionBase(pinned), normalizedContext, denial);
        }
      }
      const allowed = candidates.filter((candidate) =>
        !this.candidateModelAccessDenial(candidate, normalizedContext));
      if (allowed.length === 0) {
        const denial = this.candidateModelAccessDenial(candidates[0], normalizedContext)!;
        return this.modelAccessDeniedSelection(selectionBase(candidates[0]), normalizedContext, denial);
      }
      const picked = this.selectCandidate(allowed, normalizedContext, now);
      selected = picked.candidate;
      reason = picked.reason;
      const rotationExcluded = candidates.some((candidate) => candidate.rotationOptOut) &&
        candidates.some((candidate) => !candidate.rotationOptOut);
      skipped = candidates
        .filter((candidate) => candidate.id !== selected.id)
        .map((candidate) => ({
          candidate,
          reason: this.skipReason(candidate, normalizedContext, now, rotationExcluded)
        }))
        .filter((entry): entry is { candidate: PrimaryCandidate; reason: PrimarySelectionSkipReason } => entry.reason !== null)
        .map(({ candidate, reason: skipReason }) => ({
          candidateId: candidate.id,
          keyId: candidate.keyId,
          keyLabel: candidate.keyLabel,
          reason: skipReason
        }));
    }
    const health = this.health.forProfile(selected.id);
    return {
      config: selected.config,
      profileId: selected.profileId,
      keyId: selected.keyId,
      keyLabel: selected.keyLabel,
      candidateId: selected.id,
      profileName: selected.name,
      generation: this.generation,
      healthVersion: health.version,
      healthFailures: health.failures,
      context: normalizedContext,
      reason,
      ...(selected.keyModelAccess ? { keyModelAccess: selected.keyModelAccess } : {}),
      ...(selected.keyAdmission ? { keyAdmission: selected.keyAdmission } : {}),
      ...(selected.keyRateLimit ? { keyRateLimit: selected.keyRateLimit } : {}),
      ...(skipped.length > 0 ? { skipped } : {})
    };
  }

  private candidateModelAccessLayers(candidate: PrimaryCandidate): ModelAccessLayer[] {
    return [
      routeModelAccessLayer("primary", candidate.primary.model_access),
      ...(candidate.keyModelAccess
        ? [{
            label: `primary.api_keys[${candidate.keyLabel || candidate.keyId || "key"}].model_access`,
            policy: candidate.keyModelAccess
          }]
        : [])
    ];
  }

  private candidateModelAccessDenial(
    candidate: PrimaryCandidate,
    context: Required<PrimaryRouteRequestContext>,
    conflictWith?: string
  ): ModelAccessDeniedError | null {
    const model = deriveOpenAiModel(context.model, candidate, context.modelRoute);
    return modelAccessDeniedError(this.candidateModelAccessLayers(candidate), model, conflictWith);
  }

  private runtimeModelAccessDenial(
    config: CompactGateConfig,
    context: Required<PrimaryRouteRequestContext>
  ): ModelAccessDeniedError | null {
    const splitCompact = context.modelRoute === "compact" && config.compact.upstream_mode === "split";
    const field = splitCompact ? "compact" : "primary";
    const route = splitCompact ? config.compact : config.primary;
    const topKey = enabledApiKeyPool(route)[0];
    const model = context.model === null
      ? null
      : topKey?.model_override?.trim() || deriveOpenAiModel(context.model, config, context.modelRoute);
    return modelAccessDeniedError([
      routeModelAccessLayer(field, route.model_access),
      ...(topKey?.model_access
        ? [{
            label: `${field}.api_keys[${topKey.label || topKey.id}].model_access`,
            policy: topKey.model_access
          }]
        : [])
    ], model);
  }

  private modelAccessDeniedSelection(
    base: Pick<PrimaryRouteSelection,
      "config" | "profileId" | "keyId" | "keyLabel" | "candidateId" | "profileName" | "keyModelAccess" | "keyAdmission" | "keyRateLimit">,
    context: Required<PrimaryRouteRequestContext>,
    error: ModelAccessDeniedError
  ): PrimaryRouteSelection {
    const health = base.candidateId ? this.health.get(base.candidateId) : null;
    return {
      ...base,
      generation: this.generation,
      healthVersion: health?.version ?? 0,
      healthFailures: health?.failures ?? 0,
      context,
      reason: "model_not_available",
      modelAccessError: error.message
    };
  }

  private selectCandidate(
    candidates: PrimaryCandidate[],
    context: Required<PrimaryRouteRequestContext>,
    now: number
  ): { candidate: PrimaryCandidate; reason: PrimarySelectionReason } {
    // Account-bound credentials stay reachable through manual apply or a pinned
    // active profile, but automatic rotation never hands them traffic — a
    // failover to one would silently reuse the bound account's authorization
    // against a different upstream account.
    const rotationPool = candidates.some((candidate) => candidate.rotationOptOut)
      ? candidates.filter((candidate) => !candidate.rotationOptOut)
      : candidates;
    const selectionPool = rotationPool.length > 0 ? rotationPool : candidates;

    const stickyProfileId = this.stickiness.selectProfileId(
      context,
      (profileId) => this.usableCandidate(selectionPool, context, now, profileId) !== null
    );
    const sticky = stickyProfileId
      ? this.usableCandidate(selectionPool, context, now, stickyProfileId)
      : null;
    if (sticky) {
      return { candidate: sticky, reason: "sticky" };
    }

    // Three-zone admission (sub2api's window-cost reserve, mapped onto the
    // traffic we already observe): a key that was rate-limited at least once
    // since its last success and is no longer cooling is "sticky-only" — keep
    // serving the sessions already bound to it, stop taking new ones. A success
    // moves it back into the free zone automatically.
    const eligible = selectionPool.filter(
      (candidate) => this.isEligible(candidate, context, now) &&
        !this.isStickyOnly(candidate, now)
    );
    if (eligible.length === 0) {
      return {
        candidate: firstRecoveringCandidate(selectionPool, candidate => Math.max(
          this.health.blockedUntil(
            candidate.id, deriveOpenAiModel(context.model, candidate, context.modelRoute), now
          ),
          this.rateLimitUntil(candidate, now)
        ), now, this.random),
        reason: "recovering"
      };
    }

    // Priority is an admission tier, not a score bonus that load penalties can
    // outweigh. Compare only siblings; profile order and existing pins keep
    // their original semantics, and blocked tiers cannot suppress a fallback.
    const priorities = new Map<string, number>();
    for (const candidate of eligible) {
      priorities.set(candidate.profileId, Math.max(priorities.get(candidate.profileId) ?? 0, candidate.keyPriority));
    }
    const scored = eligible
      .filter((candidate) => candidate.keyPriority === priorities.get(candidate.profileId))
      .map((candidate) => ({
        candidate,
        score: this.scoreCandidate(candidate, now)
      }))
      .sort((left, right) => right.score !== left.score
        ? right.score - left.score
        : left.candidate.order - right.candidate.order);
    const best = scored[0];
    if (!best) {
      return { candidate: candidates[0], reason: "recovering" };
    }

    const cutoff = scored[Math.min(TOP_K_CANDIDATES, scored.length) - 1].score;
    const topK = scored.filter((candidate) =>
      best.score - candidate.score <= TOP_K_SCORE_WINDOW && candidate.score >= cutoff);
    return { candidate: topK.length <= 1 ? best.candidate : weightedChoice(topK, this.random), reason: "priority" };
  }

  private scoreCandidate(candidate: PrimaryCandidate, now: number): number {
    const health = this.health.forProfile(candidate.id);
    const total = health.successes + health.failures;
    const errorRate = total > 0 ? health.failures / total : 0;
    const latencyPenalty = health.lastFirstTokenMs === null
      ? 0
      : Math.min(200, Math.round(health.lastFirstTokenMs / 100));
    // Stale observations must reach zero, including when the top-seven cutoff applies.
    const historyPenalty = health.lastResultAt !== null && now - health.lastResultAt < TRANSIENT_COOLDOWN_MS
      ? health.transientFailures * 40 + Math.round(errorRate * ERROR_RATE_PENALTY) + latencyPenalty : 0;

    return (
      10_000 -
      candidate.order * 500 -
      health.inFlight * 80 -
      historyPenalty +
      (candidate.active ? 1_000 : 0)
    );
  }

  private usableCandidate(
    candidates: PrimaryCandidate[],
    context: Required<PrimaryRouteRequestContext>,
    now: number,
    profileId: string
  ): PrimaryCandidate | null {
    const candidate = candidates.find((item) => item.id === profileId);
    return candidate && this.isEligible(candidate, context, now) ? candidate : null;
  }

  private isEligible(
    candidate: PrimaryCandidate,
    context: Required<PrimaryRouteRequestContext>,
    now: number
  ): boolean {
    return this.health.blockedUntil(candidate.id, deriveOpenAiModel(context.model, candidate, context.modelRoute), now) <= now &&
      this.rateLimitUntil(candidate, now) <= now;
  }

  /** Elapsed-clock deadline when this candidate's local sliding window has room again. */
  private skipReason(
    candidate: PrimaryCandidate,
    context: Required<PrimaryRouteRequestContext>,
    now: number,
    rotationExcluded: boolean
  ): PrimarySelectionSkipReason | null {
    if (this.candidateModelAccessDenial(candidate, context)) return "model_access";
    if (rotationExcluded && candidate.rotationOptOut) return "rotation_opt_out";
    if (this.rateLimitUntil(candidate, now) > now) return "local_rate_limited";
    const health = this.health.get(candidate.id);
    const state = candidateHealthState(health, now);
    if (state !== "healthy") return state;
    if (this.isStickyOnly(candidate, now)) return "sticky_only";
    const model = deriveOpenAiModel(context.model, candidate, context.modelRoute);
    if (model && (health?.modelCooldowns.get(model)?.until ?? 0) > now) return "model_cooldown";
    return null;
  }

  private rateLimitUntil(candidate: PrimaryCandidate, now: number): number {
    if (!candidate.keyRateLimit) return 0;
    const health = this.health.get(candidate.id);
    if (!health) return 0;
    const waitMs = this.rateLimiter.retryAfterMs(health, candidate.keyRateLimit, now);
    return waitMs > 0 ? now + waitMs : 0;
  }

  /**
   * The middle of the three admission zones: rate-limited at least once since
   * the last success, no longer actively cooling, no success since. The key
   * still works — it serves the sessions already bound to it (that path checks
   * `isEligible`, not this) — but it stops taking new ones until a success
   * moves it back to the free zone.
   */
  private isStickyOnly(candidate: PrimaryCandidate, now: number): boolean {
    const health = this.health.forProfile(candidate.id);
    return health.stickyOnlyUntil > now;
  }

  private runtimeAdmissionInstance(keyId: string): { inFlight: number } {
    let instance = this.runtimeAdmission.get(keyId);
    if (!instance) {
      instance = { inFlight: 0 };
      this.runtimeAdmission.set(keyId, instance);
    }
    return instance;
  }

  private cleanupExpiredState(now: number): void {
    this.stickiness.cleanup(this.now());
    this.health.cleanupExpiredModelCooldowns(now);
  }
}

function selectionBase(candidate: PrimaryCandidate): Pick<PrimaryRouteSelection,
  "config" | "profileId" | "keyId" | "keyLabel" | "candidateId" | "profileName" | "keyModelAccess" | "keyAdmission" | "keyRateLimit"> {
  return {
    config: candidate.config,
    profileId: candidate.profileId,
    keyId: candidate.keyId,
    keyLabel: candidate.keyLabel,
    candidateId: candidate.id,
    profileName: candidate.name,
    ...(candidate.keyModelAccess ? { keyModelAccess: candidate.keyModelAccess } : {}),
    ...(candidate.keyAdmission ? { keyAdmission: candidate.keyAdmission } : {}),
    ...(candidate.keyRateLimit ? { keyRateLimit: candidate.keyRateLimit } : {})
  };
}

function candidateHealthState(
  health: ProfileHealth | null,
  now: number
): PrimaryFailoverCandidateState {
  if (!health) return "healthy";
  if (health.quarantineUntil > now) return "quarantined";
  if (health.cooldownUntil > now) return "cooling";
  if (health.rateLimitUntil > now) return "rate_limited";
  if (health.stickyOnlyUntil > now) return "sticky_only";
  return "healthy";
}

function weightedChoice(
  candidates: ScoredCandidate[],
  random: () => number
): PrimaryCandidate {
  const minScore = Math.min(...candidates.map((candidate) => candidate.score));
  const weights = candidates.map((candidate) => Math.max(1, candidate.score - minScore + 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let roll = random() * total;
  for (let index = 0; index < candidates.length; index += 1) {
    roll -= weights[index];
    if (roll <= 0) {
      return candidates[index].candidate;
    }
  }

  return candidates[0].candidate;
}
