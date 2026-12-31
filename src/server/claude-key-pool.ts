import type { IncomingHttpHeaders } from "node:http";
import { createHash } from "node:crypto";
import type {
  ClaudeKeySelectionReason,
  ClaudePrimaryConfig,
  ClaudeSchedulingResetScope,
  CompactGateConfig,
  HealthClaudeKey,
  HealthClaudeKeyState,
  HealthClaudeProfile,
  HealthClaudeScheduling,
  HealthClaudeScene,
  KeyAdmissionPolicy,
  PrimaryKeyStrategy,
  SchedulingEvent,
  StreamOutcome,
  UpstreamApiKey
} from "../shared/types.js";
import { CLAUDE_SCENES } from "../shared/claude-scheduling.js";
import { AdmissionError, AdmissionGate } from "./admission-queue.js";
import { KeyRateLimiter, KeyRateLimitError } from "./rate-limit.js";
import { credentialCandidateId, DIRECT_API_KEY_ID, enabledApiKeyPool } from "./credentials.js";
import {
  assertModelAccessAllowed,
  keyModelAccessLabel,
  ModelAccessDeniedError,
  modelAccessDeniedError,
  routeModelAccessLayer
} from "./model-access.js";
import { profileConfigToRuntime } from "./config-profile-scope.js";
import { readTrimmedString } from "./http-utils.js";
import { enforceMaxEntries, rememberMapEntry } from "./primary-failover-limits.js";
import { firstRecoveringCandidate } from "./primary-failover-health.js";
import { rateLimitCooldownMs } from "./primary-failover-result.js";
import { classifyRequestResult } from "./result-category.js";
import { SchedulingEventBuffer } from "./scheduling-events.js";

/**
 * Claude-scope key pool selection. Codex gets its rotation from
 * `PrimaryFailoverState`; the Claude route has no failover machinery of its
 * own, so this is a deliberately smaller cousin: per-key health, first-failure
 * auth quarantine, Retry-After rate-limit cooldowns, session affinity and the
 * same fill_first / spread order semantics. The routed profile (scene map,
 * explicit header, or active) is chosen exactly as before — this only decides
 * *which key of that profile* carries the request.
 */

const AUTH_QUARANTINE_MS = 30 * 60 * 1000;
const TRANSIENT_THRESHOLD = 3;
const TRANSIENT_COOLDOWN_MS = 60 * 1000;
const TRANSIENT_COOLDOWN_MAX_MS = 5 * 60 * 1000;
const SESSION_STICKY_TTL_MS = 30 * 60 * 1000;
/** Same bound the codex stickiness store uses; sessions arrive from clients. */
const MAX_STICKY_ENTRIES = 2_048;

interface ClaudeKeyHealth {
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
  /**
   * Past the cooldown but not yet trusted: `sticky_reserve_seconds` after a 429
   * clears, the key still serves its own pinned sessions and takes no new ones.
   */
  stickyOnlyUntil: number;
  lastResultAt: number | null;
  lastFirstTokenMs: number | null;
}

export type { ClaudeKeySelectionReason } from "../shared/types.js";

export type ClaudeSelectionSkipReason =
  | "local_rate_limited"
  | "model_access"
  | "rotation_opt_out"
  | "quarantined"
  | "cooling"
  | "rate_limited"
  | "sticky_only";

export interface ClaudeSelectionSkip {
  keyId: string;
  keyLabel: string;
  reason: ClaudeSelectionSkipReason;
}

export interface ClaudeKeySelection {
  keyId: string;
  apiKey: string;
  reason?: ClaudeKeySelectionReason;
  /** Selected key's final upstream model override, when configured. */
  modelOverride?: string | null;
  /** Hard-excluded keys in pool selection; absent when none were skipped. */
  skipped?: ClaudeSelectionSkip[];
}

interface ClaudeSessionPin {
  keyId: string;
  expiresAt: number;
}

export interface ClaudeKeyPoolResult {
  status: number;
  accountFailure?: "auth" | "quota" | null;
  responseHeaders: IncomingHttpHeaders;
  firstTokenMs?: number | null;
  streamOutcome?: StreamOutcome | null;
  errorSummary?: string | null;
}

export type ClaudeAdmissionEvent =
  | { type: "waiting"; keyId: string; keyLabel: string; policy: KeyAdmissionPolicy }
  | { type: "admitted"; keyId: string; keyLabel: string; policy: KeyAdmissionPolicy; waitMs: number }
  | { type: "stale"; keyId: string; keyLabel: string; policy: KeyAdmissionPolicy; waitMs: number }
  | { type: "rejected"; keyId: string; keyLabel: string; policy: KeyAdmissionPolicy; waitMs: number; error: AdmissionError }
  | { type: "rate_limited"; keyId: string; keyLabel: string; error: KeyRateLimitError };

export class ClaudeKeyPoolState {
  private readonly health = new Map<string, ClaudeKeyHealth>();
  private readonly signatures = new Map<string | null, Map<string, string>>();
  private readonly reservations = new WeakMap<ClaudeKeySelection, {
    health: ClaudeKeyHealth;
    version: number;
    composite: string;
    profileId: string | null;
    keyId: string;
    sessionKey: string | null;
    sessionPin: ClaudeSessionPin | undefined;
    reserveMs: number;
  }>();

  /** profile/session -> profile/key composite, the prompt-cache affinity. */
  private readonly sessionStickiness = new Map<string, ClaudeSessionPin>();

  private readonly admission = new AdmissionGate();
  private readonly rateLimiter: KeyRateLimiter;
  private admissionEpoch = 0;
  private readonly eventBuffer = new SchedulingEventBuffer();
  private readonly now: () => number;
  private readonly elapsedNow: () => number;
  private readonly random: () => number;

  constructor(options: { now?: () => number; random?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.elapsedNow = options.now ?? (() => performance.now());
    this.rateLimiter = new KeyRateLimiter(() => this.elapsedNow());
    this.random = options.random ?? Math.random;
  }

  /**
   * Pick the key for a request that the routing already resolved to `config`.
   * Named keys keep their health and session history even before a second key is added.
   * A standalone direct credential still follows the unpooled route.
   */
  select(
    config: CompactGateConfig,
    profileId: string | null,
    headers: IncomingHttpHeaders,
    reserve = true,
    model?: string | null
  ): ClaudeKeySelection | null {
    const entries = enabledApiKeyPool(config.claude.primary);
    this.reconcile(config, profileId);
    if (!entries.length || (entries.length === 1 && entries[0].id === DIRECT_API_KEY_ID)) {
      assertModelAccessAllowed([routeModelAccessLayer("claude.primary", config.claude.primary.model_access)], model);
      return null;
    }

    const now = this.elapsedNow();
    const stickyNow = this.now();
    this.cleanupStickiness(stickyNow);
    const session = extractClaudeSessionKey(headers);
    const sessionKey = session === null ? null : JSON.stringify([profileId, session]);
    const allowed = this.allowedEntriesForModel(config, profileId, entries, sessionKey, stickyNow, model);
    const chosen = this.chooseEntry(config, profileId, allowed, sessionKey, now, stickyNow);
    const skipped = this.preChoiceSkips(config, entries, allowed, chosen.skipped);
    const hasModel = typeof model === "string" && model.trim().length > 0;
    const modelOverride = hasModel ? chosen.entry.model_override?.trim() || null : null;
    if (reserve) {
      const selection = this.reserve(chosen.entry, profileId, sessionKey, config, chosen.reason, modelOverride);
      if (skipped.length > 0) selection.skipped = skipped;
      return selection;
    }
    return {
      keyId: chosen.entry.id,
      apiKey: chosen.entry.api_key,
      reason: chosen.reason,
      modelOverride,
      ...(skipped.length > 0 ? { skipped } : {})
    };
  }

  /**
   * Select a key and, when that key has an admission policy, wait for its
   * bounded FIFO slot before reserving. Returns `"stale"` when config/health
   * changed while queued so the caller re-resolves routing and retries instead
   * of sending to a removed or replaced key.
   */
  async selectAdmitted(
    config: CompactGateConfig,
    profileId: string | null,
    headers: IncomingHttpHeaders,
    model: string | null | undefined,
    options: {
      signal?: AbortSignal;
      remainingMs: number;
      onAdmissionEvent?: (event: ClaudeAdmissionEvent) => void;
    }
  ): Promise<{ status: "selected"; selection: ClaudeKeySelection | null } | { status: "stale" }> {
    const selection = this.select(config, profileId, headers, false, model);
    if (!selection) {
      return { status: "selected", selection: null };
    }
    const entry = enabledApiKeyPool(config.claude.primary).find((item) => item.id === selection.keyId);
    if (!entry) {
      return { status: "stale" };
    }
    const session = extractClaudeSessionKey(headers);
    const sessionKey = session === null ? null : JSON.stringify([profileId, session]);
    const reason = selection.reason ?? "priority_fill";
    const modelOverride = selection.modelOverride ?? null;
    const keyLabel = entry.label.trim() || entry.id;
    const composite = credentialCandidateId(profileId, entry.id);
    const health = this.healthFor(composite);
    if (entry.admission && entry.rate_limit) {
      const waitMs = this.rateLimiter.retryAfterMs(health, entry.rate_limit, this.elapsedNow());
      if (waitMs > 0) {
        const error = new KeyRateLimitError(keyLabel, entry.rate_limit, waitMs);
        options.onAdmissionEvent?.({ type: "rate_limited", keyId: entry.id, keyLabel, error });
        throw error;
      }
    }
    if (!entry.admission) {
      try {
        const reserved = this.reserve(entry, profileId, sessionKey, config, reason, modelOverride);
        if (selection.skipped?.length) reserved.skipped = selection.skipped;
        return { status: "selected", selection: reserved };
      } catch (error) {
        if (error instanceof KeyRateLimitError) {
          options.onAdmissionEvent?.({ type: "rate_limited", keyId: entry.id, keyLabel, error });
        }
        throw error;
      }
    }
    const epoch = this.admissionEpoch;
    const isCurrent = () =>
      this.admissionEpoch === epoch &&
      this.health.get(composite) === health &&
      enabledApiKeyPool(config.claude.primary).some(
        (item) => item.id === entry.id && item.api_key === entry.api_key
      );
    options.onAdmissionEvent?.({ type: "waiting", keyId: entry.id, keyLabel, policy: entry.admission });
    const admissionStarted = performance.now();
    let outcome;
    try {
      outcome = await this.admission.acquire(health, entry.admission, {
        active: () => health.inFlight,
        isCurrent,
        tryReserve: () => {
          if (!isCurrent()) return null;
          const reserved = this.reserve(entry, profileId, sessionKey, config, reason, modelOverride);
          if (selection.skipped?.length) reserved.skipped = selection.skipped;
          return reserved;
        },
        signal: options.signal,
        remainingMs: options.remainingMs,
        label: entry.label || entry.id
      });
    } catch (error) {
      if (error instanceof AdmissionError) {
        options.onAdmissionEvent?.({
          type: "rejected",
          keyId: entry.id,
          keyLabel,
          policy: entry.admission,
          waitMs: Math.max(0, Math.round(performance.now() - admissionStarted)),
          error
        });
      } else if (error instanceof KeyRateLimitError) {
        options.onAdmissionEvent?.({ type: "rate_limited", keyId: entry.id, keyLabel, error });
      }
      throw error;
    }
    const waitMs = Math.max(0, Math.round(performance.now() - admissionStarted));
    if (outcome.status === "acquired") {
      options.onAdmissionEvent?.({
        type: "admitted",
        keyId: entry.id,
        keyLabel,
        policy: entry.admission,
        waitMs
      });
      return { status: "selected", selection: outcome.value };
    }
    options.onAdmissionEvent?.({
      type: "stale",
      keyId: entry.id,
      keyLabel,
      policy: entry.admission,
      waitMs
    });
    return { status: "stale" };
  }

  /** Wake queued waiters after a config change so they re-resolve fresh config. */
  invalidateAdmission(): void {
    this.admissionEpoch += 1;
    this.admission.wakeAll();
  }

  /** Stop admitting new work and reject queued waiters; active requests keep running. */
  closeAdmission(): void {
    this.admission.close();
  }

  pendingAdmission(profileId: string | null, keyId: string): number {
    const health = this.health.get(credentialCandidateId(profileId, keyId));
    return health ? this.admission.pending(health) : 0;
  }

  /**
   * Read-only key preview for route trials: applies the same selection rules
   * as `select` without reconciling, cleaning pins, or reserving in-flight
   * load. Returns only public identity (id, label, reason), never the key.
   */
  previewKey(
    config: CompactGateConfig,
    profileId: string | null,
    headers: IncomingHttpHeaders,
    model?: string | null
  ): {
    keyId: string;
    keyLabel: string | null;
    reason: ClaudeKeySelectionReason;
    modelOverride?: string | null;
    skipped?: ClaudeSelectionSkip[];
  } | null {
    const entries = enabledApiKeyPool(config.claude.primary);
    if (!entries.length || (entries.length === 1 && entries[0].id === DIRECT_API_KEY_ID)) {
      assertModelAccessAllowed([routeModelAccessLayer("claude.primary", config.claude.primary.model_access)], model);
      return null;
    }
    const stickyNow = this.now();
    const session = extractClaudeSessionKey(headers);
    const sessionKey = session === null ? null : JSON.stringify([profileId, session]);
    const allowed = this.allowedEntriesForModel(config, profileId, entries, sessionKey, stickyNow, model);
    const chosen = this.chooseEntry(config, profileId, allowed, sessionKey, this.elapsedNow(), stickyNow);
    const skipped = this.preChoiceSkips(config, entries, allowed, chosen.skipped);
    const hasModel = typeof model === "string" && model.trim().length > 0;
    const modelOverride = hasModel ? chosen.entry.model_override?.trim() : undefined;
    return {
      keyId: chosen.entry.id,
      keyLabel: chosen.entry.label.trim() || null,
      reason: chosen.reason,
      ...(modelOverride ? { modelOverride } : {}),
      ...(skipped.length > 0 ? { skipped } : {})
    };
  }

  /**
   * Keys that may serve this model under their local policy. Each key is
   * checked with its own effective target model (`model_override` wins). A
   * session pin or fixed first key that the policy excludes is a conflict, not
   * a hint to move the request to another credential.
   */
  private allowedEntriesForModel(
    config: CompactGateConfig,
    profileId: string | null,
    entries: UpstreamApiKey[],
    sessionKey: string | null,
    stickyNow: number,
    model?: string | null
  ): UpstreamApiKey[] {
    const hasModel = typeof model === "string" && model.trim().length > 0;
    const effectiveModel = (entry: UpstreamApiKey) => hasModel ? entry.model_override?.trim() || model : model;
    const denialFor = (entry: UpstreamApiKey, conflictWith?: string) => modelAccessDeniedError([
      routeModelAccessLayer("claude.primary", config.claude.primary.model_access),
      ...(entry.model_access ? [{
        label: keyModelAccessLabel("claude.primary", entry),
        policy: entry.model_access
      }] : [])
    ], effectiveModel(entry), conflictWith);
    if (config.claude.primary.rotation_opt_out === true) {
      const first = entries[0];
      const denial = denialFor(first, `fixed key "${first.label || first.id}"`);
      if (denial) throw denial;
      return [first];
    }
    if (sessionKey) {
      const pin = this.sessionStickiness.get(sessionKey);
      if (pin && pin.expiresAt > stickyNow) {
        const pinned = entries.find((entry) => credentialCandidateId(profileId, entry.id) === pin.keyId);
        const denial = pinned ? denialFor(pinned, `pinned key "${pinned.label || pinned.id}"`) : null;
        if (denial) throw denial;
      }
    }
    const allowed = entries.filter((entry) => !denialFor(entry));
    if (allowed.length === 0) {
      const denied = entries.find((entry) => denialFor(entry)) ?? entries[0];
      throw denialFor(denied) ?? new ModelAccessDeniedError(
        `Model "${effectiveModel(denied)?.trim() || "(unknown)"}" is not allowed by any key in claude.primary.`,
        effectiveModel(denied)?.trim() || null
      );
    }
    return allowed;
  }

  private chooseEntry(
    config: CompactGateConfig,
    profileId: string | null,
    entries: UpstreamApiKey[],
    sessionKey: string | null,
    now: number,
    stickyNow: number
  ): { entry: UpstreamApiKey; reason: ClaudeKeySelectionReason; skipped: ClaudeSelectionSkip[] } {
    // Explicit fixed selection overrides affinity, even while the key is cooling.
    if (config.claude.primary.rotation_opt_out === true) {
      return { entry: entries[0], reason: "rotation_opt_out", skipped: [] };
    }
    if (sessionKey) {
      const pin = this.sessionStickiness.get(sessionKey);
      if (pin && pin.expiresAt > stickyNow) {
        const pinned = entries.find((entry) => credentialCandidateId(profileId, entry.id) === pin.keyId);
        if (pinned) {
          const composite = credentialCandidateId(profileId, pinned.id);
          if (!this.isBlocked(composite, now) && this.rateLimitUntil(composite, pinned, now) <= now) {
            return { entry: pinned, reason: "session_pin", skipped: [] };
          }
        }
      }
    }

    const spread = config.claude.primary.key_strategy === "spread";
    const candidates = entries.map((entry, index) => ({
      id: credentialCandidateId(profileId, entry.id),
      entry,
      order: spread ? 0 : index
    }));

    // fill_first: the earliest eligible key wins; concurrent requests see the
    // same pin until its quarantine lands. spread: siblings share one slot and
    // the pick rolls across them so new sessions spread without any key's
    // quota being the single hot spot. A key inside its post-429 reserve window
    // is skipped here — it only serves the session already pinned to it above.
    const eligible = candidates
      .map((candidate) => ({
        ...candidate,
        blockedUntil: Math.max(
          this.blockedUntil(candidate.id, now),
          this.rateLimitUntil(candidate.id, candidate.entry, now)
        )
      }))
      .filter((candidate) => candidate.blockedUntil <= now && !this.isStickyOnly(candidate.id, now))
      .sort((left, right) =>
        left.blockedUntil !== right.blockedUntil
          ? left.blockedUntil - right.blockedUntil
          : left.order - right.order
      );
    const priority = Math.max(...eligible.map((candidate) => candidate.entry.priority ?? 0));
    const pick = eligible.length > 0
      ? rollAmong(eligible.filter((candidate) => (candidate.entry.priority ?? 0) === priority), this.random)
      : firstRecoveringCandidate(candidates, candidate => Math.max(
          this.blockedUntil(candidate.id, now),
          this.rateLimitUntil(candidate.id, candidate.entry, now)
        ), now, this.random);

    const skipped = entries
      .filter((entry) => entry.id !== pick.entry.id)
      .map((entry) => ({ entry, reason: this.skipReason(profileId, entry, now) }))
      .filter((item): item is { entry: UpstreamApiKey; reason: ClaudeSelectionSkipReason } => item.reason !== null)
      .map(({ entry, reason }) => ({
        keyId: entry.id,
        keyLabel: entry.label.trim() || entry.id,
        reason
      }));
    return {
      entry: pick.entry,
      reason: eligible.length === 0 ? "recovering" : spread ? "priority_spread" : "priority_fill",
      skipped
    };
  }

  private preChoiceSkips(
    config: CompactGateConfig,
    entries: UpstreamApiKey[],
    allowed: UpstreamApiKey[],
    chosenSkipped: ClaudeSelectionSkip[]
  ): ClaudeSelectionSkip[] {
    const skips: ClaudeSelectionSkip[] = [];
    if (config.claude.primary.rotation_opt_out === true) {
      for (const entry of entries.slice(1)) {
        skips.push({ keyId: entry.id, keyLabel: entry.label.trim() || entry.id, reason: "rotation_opt_out" });
      }
    } else {
      const allowedIds = new Set(allowed.map((entry) => entry.id));
      for (const entry of entries) {
        if (!allowedIds.has(entry.id)) {
          skips.push({ keyId: entry.id, keyLabel: entry.label.trim() || entry.id, reason: "model_access" });
        }
      }
    }
    const seen = new Set(skips.map((item) => item.keyId));
    for (const item of chosenSkipped) {
      if (!seen.has(item.keyId)) {
        seen.add(item.keyId);
        skips.push(item);
      }
    }
    return skips;
  }

  private skipReason(
    profileId: string | null,
    entry: UpstreamApiKey,
    now: number
  ): ClaudeSelectionSkipReason | null {
    const composite = credentialCandidateId(profileId, entry.id);
    if (this.rateLimitUntil(composite, entry, now) > now) return "local_rate_limited";
    const state = claudeKeyState(this.health.get(composite), now);
    if (state !== "healthy") return state;
    if (this.isStickyOnly(composite, now)) return "sticky_only";
    return null;
  }

  private reserve(
    key: UpstreamApiKey,
    profileId: string | null,
    sessionKey: string | null,
    config: CompactGateConfig,
    reason: ClaudeKeySelectionReason,
    modelOverride: string | null
  ): ClaudeKeySelection {
    const composite = credentialCandidateId(profileId, key.id);
    const health = this.healthFor(composite);
    if (key.rate_limit) {
      this.rateLimiter.consume(health, key.rate_limit, key.label?.trim() || key.id);
    }
    health.inFlight += 1;
    // The reservation WeakMap is keyed by this exact object; never copy it.
    const selection: ClaudeKeySelection = {
      keyId: key.id,
      apiKey: key.api_key,
      reason,
      ...(modelOverride ? { modelOverride } : {})
    };
    this.reservations.set(selection, {
      health, version: health.version, composite, profileId, keyId: key.id, sessionKey,
      sessionPin: sessionKey ? this.sessionStickiness.get(sessionKey) : undefined,
      reserveMs: (config.claude.primary.sticky_reserve_seconds ?? 0) * 1000
    });
    return selection;
  }

  /** Null means no upstream attempt: release only, without health or affinity evidence. */
  recordResult(
    selection: ClaudeKeySelection | null,
    result: ClaudeKeyPoolResult | null
  ): void {
    if (!selection) return;
    const reservation = this.reservations.get(selection);
    if (!reservation) return;
    this.reservations.delete(selection);
    const { health, composite, profileId, keyId, sessionKey, reserveMs, version } = reservation;
    health.inFlight = Math.max(0, health.inFlight - 1);
    this.admission.notify(health);
    // Even A -> B -> A creates a different health instance. Settle the original
    // reservation exactly once, never a newly enabled instance with the same ID.
    if (!result || this.health.get(composite) !== health) return;
    const now = this.elapsedNow();
    const previousState = claudeKeyState(health, now);
    const recordTransition = (reason: string | null) => {
      const nextState = claudeKeyState(health, now);
      if (reason && nextState !== previousState) {
        this.eventBuffer.record({
          at: this.now(),
          scope: "claude",
          kind: "state_changed",
          profileId,
          targetId: keyId,
          fromState: previousState,
          toState: nextState,
          reason
        });
      }
    };
    const category = classifyRequestResult({
      status: result.status,
      errorSummary: result.errorSummary ?? null,
      streamOutcome: result.streamOutcome ?? null,
      accountFailure: result.accountFailure ?? null,
      responseHeaders: result.responseHeaders,
      unmatchedClientError: "request_shape"
    });
    if (category === "client_cancel") return;

    if (category === "success") {
      health.successes += 1;
      health.lastResultAt = now;
      health.lastFirstTokenMs = result.firstTokenMs ?? health.lastFirstTokenMs;
      if (version !== health.version) return;
      // A success is direct proof the key is whole again — it ends the
      // quarantine, clears the transient window and refreshes the session pin.
      health.authFailures = 0;
      health.quotaFailures = 0;
      health.rateLimitFailures = 0;
      health.transientFailures = 0;
      health.quarantineUntil = 0;
      health.rateLimitUntil = 0;
      health.cooldownUntil = 0;
      health.stickyOnlyUntil = 0;
      if (sessionKey) {
        const stickyNow = this.now();
        const owner = this.sessionStickiness.get(sessionKey);
        if (!owner || owner.expiresAt <= stickyNow || owner.keyId === composite || owner === reservation.sessionPin) {
          this.rememberSessionPin(sessionKey, composite, stickyNow);
        }
      }
      recordTransition("success");
      return;
    }

    if (category === "auth" || category === "quota") {
      health.failures += 1;
      health.lastResultAt = now;
      if (category === "auth") health.authFailures += 1;
      else health.quotaFailures += 1;
      health.version += 1;
      // Self-describing: the upstream says this credential — or its budget, in
      // one-api's "Budget pool quota has been exhausted" 402 — is no good.
      // The codex route classifies 402 as a quota verdict and cools it on the
      // first failure; leaving it out here pinned every request to the dead
      // key, because recovery is a timer or a success and no other branch ever
      // rotated it. Cool it immediately — an 11-failure window would burn that
      // many doomed requests per dead key. Never disable permanently; recovery
      // is a timer or a success.
      health.quarantineUntil = Math.max(health.quarantineUntil, now + AUTH_QUARANTINE_MS);
      recordTransition(category);
      return;
    }

    if (category === "rate_limit") {
      health.failures += 1;
      health.rateLimitFailures += 1;
      health.lastResultAt = now;
      health.version += 1;
      health.rateLimitUntil = Math.max(
        health.rateLimitUntil,
        now + rateLimitCooldownMs(result.responseHeaders, 1, this.now())
      );
      // Same reasoning as the codex route: when the cooldown expires the upstream
      // has only said "try me later", not "I am whole again", so the key stays
      // sticky-only for the configured reserve. A success ends the zone early.
      if (reserveMs > 0) {
        health.stickyOnlyUntil = Math.max(health.stickyOnlyUntil, health.rateLimitUntil + reserveMs);
      }
      recordTransition("rate_limit");
      return;
    }

    if (category === "transient") {
      health.failures += 1;
      health.transientFailures += 1;
      health.lastResultAt = now;
      health.version += 1;
      if (health.transientFailures >= TRANSIENT_THRESHOLD) {
        const multiplier = Math.max(1, health.transientFailures - TRANSIENT_THRESHOLD + 1);
        health.cooldownUntil = Math.max(
          health.cooldownUntil,
          now + Math.min(TRANSIENT_COOLDOWN_MAX_MS, TRANSIENT_COOLDOWN_MS * multiplier)
        );
      }
      recordTransition("transient");
      return;
    }

    // Request-shape and model verdicts belong to the client/model, not the key.
  }

  private reconcile(config: CompactGateConfig, profileId: string | null): void {
    const next = new Map(enabledApiKeyPool(config.claude.primary)
      .map((key) => [key.id, keySignature(config, key.api_key)]));
    const previous = this.signatures.get(profileId);
    let changed = false;
    for (const [keyId, signature] of previous ?? []) {
      if (next.get(keyId) === signature) continue;
      changed = true;
      const composite = credentialCandidateId(profileId, keyId);
      this.health.delete(composite);
      for (const [session, pin] of this.sessionStickiness) {
        if (pin.keyId === composite) this.sessionStickiness.delete(session);
      }
    }
    for (const keyId of next.keys()) {
      if (!previous?.has(keyId)) changed = true;
    }
    this.signatures.set(profileId, next);
    if (changed) this.admission.wakeAll();
  }

  /**
   * Operator reset for one current key of a Claude profile (or the default
   * route when no profile is active): `health` clears its counters, blocks and
   * model-less health evidence in place while keeping `inFlight`; `stickiness`
   * drops only that key's session pins. Returns null when the profile/key is
   * not part of the current scheduling configuration.
   */
  resetKey(
    config: CompactGateConfig,
    profileId: string | null,
    keyId: string,
    scope: ClaudeSchedulingResetScope
  ): { health_reset: boolean; stickiness_cleared: number } | null {
    const primary = this.primaryForProfile(config, profileId);
    if (!primary || !enabledApiKeyPool(primary).some((entry) => entry.id === keyId)) {
      return null;
    }
    const composite = credentialCandidateId(profileId, keyId);
    const result = scope === "health"
      ? { health_reset: this.resetKeyHealth(composite), stickiness_cleared: 0 }
      : { health_reset: false, stickiness_cleared: this.forgetSessionPins(composite) };
    this.eventBuffer.record({
      at: this.now(),
      scope: "claude",
      kind: "key_reset",
      profileId,
      targetId: keyId,
      resetScope: scope,
      healthReset: result.health_reset,
      stickinessCleared: result.stickiness_cleared
    });
    return result;
  }

  /** Newest-first bounded scheduling audit trail for the health snapshot. */
  schedulingEvents(config: CompactGateConfig): SchedulingEvent[] {
    const profiles = config.profile_scopes?.claude?.profiles ?? [];
    const activeProfileId = config.profile_scopes?.claude?.active_profile_id ?? null;
    const profileNames = new Map(profiles.map((profile) => [profile.id, profile.name]));
    const keyLabels = new Map<string, string>();
    const addKeys = (profileId: string | null, primary: ClaudePrimaryConfig) => {
      for (const entry of enabledApiKeyPool(primary)) {
        keyLabels.set(`${profileId ?? ""}\u0000${entry.id}`, entry.label.trim() || entry.id);
      }
    };
    if (activeProfileId === null) {
      addKeys(null, config.claude.primary);
    }
    for (const profile of profiles) {
      addKeys(profile.id, profileConfigToRuntime(profile.config).claude.primary);
    }
    return this.eventBuffer.snapshot((record) => {
      const profileName = record.profileId ? profileNames.get(record.profileId) ?? null : null;
      const keyLabel = record.targetId
        ? keyLabels.get(`${record.profileId ?? ""}\u0000${record.targetId}`) ?? record.targetId
        : null;
      return {
        profileName,
        targetLabel: keyLabel === null ? null : profileName ? `${profileName} · ${keyLabel}` : keyLabel
      };
    });
  }

  private primaryForProfile(
    config: CompactGateConfig,
    profileId: string | null
  ): ClaudePrimaryConfig | null {
    if (profileId === null) {
      return (config.profile_scopes?.claude?.active_profile_id ?? null) === null
        ? config.claude.primary
        : null;
    }
    const profile = (config.profile_scopes?.claude?.profiles ?? [])
      .find((item) => item.id === profileId);
    return profile ? profileConfigToRuntime(profile.config).claude.primary : null;
  }

  private resetKeyHealth(composite: string): boolean {
    const health = this.health.get(composite);
    if (!health) {
      return false;
    }
    health.transientFailures = 0;
    health.quarantineUntil = 0;
    health.rateLimitUntil = 0;
    health.cooldownUntil = 0;
    health.stickyOnlyUntil = 0;
    health.lastResultAt = null;
    health.lastFirstTokenMs = null;
    health.successes = 0;
    health.failures = 0;
    health.authFailures = 0;
    health.quotaFailures = 0;
    health.rateLimitFailures = 0;
    health.version += 1;
    return true;
  }

  private forgetSessionPins(composite: string): number {
    let removed = 0;
    for (const [session, pin] of this.sessionStickiness) {
      if (pin.keyId === composite) {
        this.sessionStickiness.delete(session);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Read-only scheduling view for the health page: active profile, scene
   * targets, and each profile's enabled key pool with derived health. Never
   * mutates health or stickiness; elapsed-clock deadlines become wall-clock ISO.
   */
  snapshot(config: CompactGateConfig): HealthClaudeScheduling {
    const profiles = config.profile_scopes?.claude?.profiles ?? [];
    const activeProfileId = config.profile_scopes?.claude?.active_profile_id ?? null;
    const profileNames = new Map(profiles.map((profile) => [profile.id, profile.name]));
    const activeProfileName = activeProfileId ? profileNames.get(activeProfileId) ?? null : null;
    const elapsed = this.elapsedNow();
    const wall = this.now();
    const toWall = (value: number) => new Date(wall + (value - elapsed)).toISOString();
    const future = (value: number) => value > elapsed ? toWall(value) : null;
    const stickyCounts = this.activeSessionCounts(wall);

    const groups: Array<{
      profileId: string | null;
      profileName: string | null;
      active: boolean;
      primary: CompactGateConfig["claude"]["primary"];
    }> = profiles.map((profile) => ({
      profileId: profile.id,
      profileName: profile.name,
      active: profile.id === activeProfileId,
      primary: profileConfigToRuntime(profile.config).claude.primary
    }));
    if (!activeProfileId) {
      groups.unshift({
        profileId: null,
        profileName: null,
        active: true,
        primary: config.claude.primary
      });
    }

    const schedulingProfiles: HealthClaudeProfile[] = groups.map((group) => {
      const keys: HealthClaudeKey[] = enabledApiKeyPool(group.primary).map((entry) => {
        const composite = credentialCandidateId(group.profileId, entry.id);
        const health = this.health.get(composite);
        const rateLimitUsage = entry.rate_limit
          ? this.rateLimiter.status(health, entry.rate_limit, elapsed)
          : null;
        return {
          key_id: entry.id,
          key_label: entry.label,
          is_direct: entry.id === DIRECT_API_KEY_ID,
          priority: entry.priority ?? 0,
          state: claudeKeyState(health, elapsed),
          in_flight: health?.inFlight ?? 0,
          ...(health && this.admission.pending(health) > 0 ? { queued: this.admission.pending(health) } : {}),
          ...(entry.admission ? { admission: { ...entry.admission } } : {}),
          ...(entry.rate_limit ? { rate_limit: { ...entry.rate_limit } } : {}),
          ...(entry.rate_limit && rateLimitUsage ? {
            rate_limit_usage: {
              used: rateLimitUsage.used,
              remaining: rateLimitUsage.remaining,
              reset_at: future(rateLimitUsage.resetAt)
            }
          } : {}),
          sticky_sessions: stickyCounts.get(composite) ?? 0,
          successes: health?.successes ?? 0,
          failures: health?.failures ?? 0,
          auth_failures: health?.authFailures ?? 0,
          quota_failures: health?.quotaFailures ?? 0,
          rate_limit_failures: health?.rateLimitFailures ?? 0,
          transient_failures: health?.transientFailures ?? 0,
          cooldown_until: future(health?.cooldownUntil ?? 0),
          quarantine_until: future(health?.quarantineUntil ?? 0),
          rate_limit_until: future(health?.rateLimitUntil ?? 0),
          sticky_only_until: future(health?.stickyOnlyUntil ?? 0),
          last_result_at: health?.lastResultAt != null ? toWall(health.lastResultAt) : null,
          last_first_token_ms: health?.lastFirstTokenMs ?? null
        };
      });
      return {
        profile_id: group.profileId,
        profile_name: group.profileName,
        active: group.active,
        key_strategy: group.primary.key_strategy as PrimaryKeyStrategy,
        rotation_opt_out: group.primary.rotation_opt_out,
        sticky_reserve_seconds: group.primary.sticky_reserve_seconds,
        keys
      };
    });

    const scenes: HealthClaudeScene[] = CLAUDE_SCENES.map((scene) => {
      const target = config.claude.scene_map[scene];
      const configuredId = target?.profile_id?.trim() || null;
      const effectiveId = configuredId ?? activeProfileId;
      return {
        scene,
        profile_id: configuredId,
        profile_name: configuredId ? profileNames.get(configuredId) ?? null : null,
        model: target?.model?.trim() || null,
        effective_profile_id: effectiveId,
        effective_profile_name: effectiveId ? profileNames.get(effectiveId) ?? null : null
      };
    });

    return {
      active_profile_id: activeProfileId,
      active_profile_name: activeProfileName,
      long_context_bytes: config.claude.long_context_bytes,
      scenes,
      profiles: schedulingProfiles
    };
  }

  private activeSessionCounts(now: number): Map<string, number> {
    const counts = new Map<string, number>();
    for (const pin of this.sessionStickiness.values()) {
      if (pin.expiresAt > now) {
        counts.set(pin.keyId, (counts.get(pin.keyId) ?? 0) + 1);
      }
    }
    return counts;
  }

  /** Test seam: proves expired pins are evicted rather than accumulating. */
  stickinessSize(): number {
    return this.sessionStickiness.size;
  }

  blockState(profileId: string, keyId: string): number | null {
    const health = this.health.get(credentialCandidateId(profileId, keyId));
    if (!health) {
      return null;
    }
    const until = Math.max(health.quarantineUntil, health.rateLimitUntil, health.cooldownUntil);
    return until > 0 ? until : null;
  }

  private healthFor(composite: string): ClaudeKeyHealth {
    const existing = this.health.get(composite);
    if (existing) {
      return existing;
    }
    const created: ClaudeKeyHealth = {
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
    this.health.set(composite, created);
    return created;
  }

  private rememberSessionPin(sessionKey: string, keyId: string, now: number): void {
    // Bounded and re-inserted on touch, so the map evicts least-recently-used
    // rather than growing once per client session for the process's lifetime.
    const previous = this.sessionStickiness.get(sessionKey);
    const entry = previous?.keyId === keyId && previous.expiresAt > now ? previous : { keyId, expiresAt: 0 };
    entry.expiresAt = now + SESSION_STICKY_TTL_MS;
    rememberMapEntry(this.sessionStickiness, sessionKey, entry);
    enforceMaxEntries(this.sessionStickiness, MAX_STICKY_ENTRIES);
  }

  private cleanupStickiness(now: number): void {
    for (const [sessionKey, pin] of this.sessionStickiness.entries()) {
      if (pin.expiresAt <= now) {
        this.sessionStickiness.delete(sessionKey);
      }
    }
  }

  private isBlocked(composite: string, now: number): boolean {
    return this.blockedUntil(composite, now) > now;
  }

  private isStickyOnly(composite: string, now: number): boolean {
    return (this.health.get(composite)?.stickyOnlyUntil ?? 0) > now;
  }

  private blockedUntil(composite: string, _now: number): number {
    const health = this.health.get(composite);
    if (!health) {
      return 0;
    }
    return Math.max(health.quarantineUntil, health.rateLimitUntil, health.cooldownUntil);
  }

  /** Elapsed-clock deadline when this key's local sliding window has room again. */
  private rateLimitUntil(composite: string, entry: UpstreamApiKey, now: number): number {
    if (!entry.rate_limit) return 0;
    const health = this.health.get(composite);
    if (!health) return 0;
    const waitMs = this.rateLimiter.retryAfterMs(health, entry.rate_limit, now);
    return waitMs > 0 ? now + waitMs : 0;
  }
}

function claudeKeyState(health: ClaudeKeyHealth | null | undefined, now: number): HealthClaudeKeyState {
  if (!health) return "healthy";
  if (health.quarantineUntil > now) return "quarantined";
  if (health.cooldownUntil > now) return "cooling";
  if (health.rateLimitUntil > now) return "rate_limited";
  if (health.stickyOnlyUntil > now) return "sticky_only";
  return "healthy";
}

function keySignature(config: CompactGateConfig, apiKey: string): string {
  const upstream = config.claude.primary;
  return createHash("sha256").update(JSON.stringify([
    upstream.base_url, upstream.upstream_protocol, upstream.proxy_url, apiKey.trim(),
    Object.entries(upstream.extra_headers).sort(([left], [right]) => left.localeCompare(right))
  ])).digest("hex");
}

function rollAmong<T extends { order: number }>(
  candidates: T[],
  random: () => number
): T {
  // fill_first: exactly one key is earliest, so the pick is deterministic —
  // concurrent traffic concentrates on it until a verdict lands (the same
  // behaviour as the codex side). spread: siblings share order 0, so roll.
  const minOrder = Math.min(...candidates.map((candidate) => candidate.order));
  const ties = candidates.filter((candidate) => candidate.order === minOrder);
  if (ties.length <= 1) {
    return ties[0];
  }
  return ties[Math.min(ties.length - 1, Math.floor(random() * ties.length))];
}

export function extractClaudeSessionKey(headers: IncomingHttpHeaders): string | null {
  return (
    readHeader(headers["x-claude-code-session-id"]) ??
    readHeader(headers["x-session-id"]) ??
    null
  );
}

function readHeader(value: IncomingHttpHeaders[string]): string | null {
  return readTrimmedString(Array.isArray(value) ? value[0] : value);
}
