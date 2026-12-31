import type { PrimaryCandidate } from "./primary-failover-types.js";
import {
  createCredentialHealth,
  type CredentialHealth
} from "./credential-scheduling.js";
import {
  enforceMaxEntries,
  normalizeMaxEntries,
  rememberMapEntry
} from "./primary-failover-limits.js";

const DEFAULT_MAX_MODEL_COOLDOWN_ENTRIES = 512;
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

export interface ProfileHealth extends CredentialHealth {
  emptyStreamFailures: number;
  modelIncompatibleFailuresByModel: Map<string, number>;
  modelCooldowns: Map<string, ModelCooldown>;
}

export interface ModelCooldown {
  until: number;
  reason: string;
}

export class PrimaryProfileHealthStore {
  private readonly health = new Map<string, ProfileHealth>();

  private readonly maxModelCooldownEntries: number;

  constructor(maxModelCooldownEntries?: number) {
    this.maxModelCooldownEntries = normalizeMaxEntries(
      maxModelCooldownEntries,
      DEFAULT_MAX_MODEL_COOLDOWN_ENTRIES
    );
  }

  forgetProfiles(profileIds: Iterable<string>): void {
    for (const profileId of profileIds) {
      this.health.delete(profileId);
    }
  }

  get(profileId: string): ProfileHealth | null {
    return this.health.get(profileId) ?? null;
  }

  /** Clear failure evidence and blocks in place, keeping the record and in-flight count. */
  reset(candidateId: string): boolean {
    const health = this.health.get(candidateId);
    if (!health) {
      return false;
    }
    health.successes = 0;
    health.failures = 0;
    health.authFailures = 0;
    health.quotaFailures = 0;
    health.transientFailures = 0;
    health.emptyStreamFailures = 0;
    health.rateLimitFailures = 0;
    health.modelIncompatibleFailuresByModel.clear();
    health.cooldownUntil = 0;
    health.quarantineUntil = 0;
    health.rateLimitUntil = 0;
    health.stickyOnlyUntil = 0;
    health.lastFirstTokenMs = null;
    health.lastResultAt = null;
    health.modelCooldowns.clear();
    health.version += 1;
    return true;
  }

  forProfile(profileId: string): ProfileHealth {
    const existing = this.health.get(profileId);
    if (existing) {
      return existing;
    }

    const created: ProfileHealth = {
      ...createCredentialHealth(),
      emptyStreamFailures: 0,
      modelIncompatibleFailuresByModel: new Map(),
      modelCooldowns: new Map()
    };
    this.health.set(profileId, created);
    return created;
  }

  reconcile(candidates: PrimaryCandidate[]): void {
    const candidateIds = new Set(candidates.map((candidate) => candidate.id));
    for (const id of [...this.health.keys()]) {
      if (!candidateIds.has(id)) {
        this.health.delete(id);
      }
    }
    for (const candidate of candidates) {
      this.forProfile(candidate.id);
    }
  }

  rememberModelCooldown(health: ProfileHealth, model: string, cooldown: ModelCooldown): void {
    rememberMapEntry(health.modelCooldowns, model, cooldown);
    enforceMaxEntries(health.modelCooldowns, this.maxModelCooldownEntries);
  }

  /**
   * Shares the model-cooldown bound, since both are keyed by the same
   * client-supplied model string and neither has a TTL to fall back on.
   */
  enforceModelFailureBound(health: ProfileHealth): void {
    enforceMaxEntries(health.modelIncompatibleFailuresByModel, this.maxModelCooldownEntries);
  }

  blockedUntil(profileId: string, model: string | null, now: number): number {
    const health = this.forProfile(profileId);
    const modelCooldown = model ? health.modelCooldowns.get(model)?.until ?? 0 : 0;
    if (model && modelCooldown > 0 && modelCooldown <= now) {
      health.modelCooldowns.delete(model);
    }

    return Math.max(
      health.cooldownUntil,
      health.quarantineUntil,
      health.rateLimitUntil,
      modelCooldown
    );
  }

  cleanupExpiredModelCooldowns(now: number): void {
    for (const health of this.health.values()) {
      for (const [model, cooldown] of health.modelCooldowns.entries()) {
        if (cooldown.until <= now) {
          health.modelCooldowns.delete(model);
        }
      }
    }
  }
}
