import { describe, expect, it } from "vitest";
import {
  CredentialGate,
  credentialCandidateScore,
  credentialCandidateUsable,
  credentialHealthState,
  credentialSkipReason,
  createCredentialHealth,
  selectCredentialCandidate,
  type CredentialCandidate
} from "../src/server/credential-scheduling.js";

function candidate(id: string, overrides: Partial<CredentialCandidate> = {}): CredentialCandidate {
  return {
    id,
    group: "pool",
    order: 0,
    priority: 0,
    active: true,
    blockedUntil: 0,
    rateLimitUntil: 0,
    stickyOnly: false,
    health: null,
    ...overrides
  };
}

describe("credential scheduling core", () => {
  it("derives credential state in the shared precedence order", () => {
    const now = 1_000;
    expect(credentialHealthState(null, now)).toBe("healthy");
    expect(credentialHealthState(undefined, now)).toBe("healthy");

    const health = createCredentialHealth();
    expect(credentialHealthState(health, now)).toBe("healthy");
    health.stickyOnlyUntil = now + 1;
    expect(credentialHealthState(health, now)).toBe("sticky_only");
    health.rateLimitUntil = now + 1;
    expect(credentialHealthState(health, now)).toBe("rate_limited");
    health.cooldownUntil = now + 1;
    expect(credentialHealthState(health, now)).toBe("cooling");
    health.quarantineUntil = now + 1;
    expect(credentialHealthState(health, now)).toBe("quarantined");
    // Expired deadlines fall back to healthy.
    expect(credentialHealthState(health, now + 1)).toBe("healthy");
  });

  it("bumps the gate epoch on invalidate but not on a plain wake", () => {
    const gate = new CredentialGate(() => 0);
    expect(gate.epoch).toBe(0);
    gate.wake();
    expect(gate.epoch).toBe(0);
    gate.invalidate();
    expect(gate.epoch).toBe(1);
    gate.invalidate();
    expect(gate.epoch).toBe(2);
  });

  it("tracks a local rate-limit window per instance and reports the retry delay", () => {
    let now = 0;
    const gate = new CredentialGate(() => now);
    const instance = {};
    const policy = { max_requests: 1, window_ms: 1_000 };
    gate.consume(instance, policy, "key-a");
    expect(gate.retryAfterMs(instance, policy, now)).toBe(1_000);
    expect(gate.status(instance, policy, now)).toEqual({ used: 1, remaining: 0, resetAt: 1_000 });
    now = 1_000;
    expect(gate.retryAfterMs(instance, policy, now)).toBe(0);
    expect(gate.status(instance, policy, now)).toEqual({ used: 0, remaining: 1, resetAt: 0 });
  });

  it("derives the shared skip reason with the local window before the health state", () => {
    const now = 1_000;
    const health = createCredentialHealth();
    expect(credentialSkipReason(null, 0, now)).toBeNull();
    expect(credentialSkipReason(health, now + 1, now)).toBe("local_rate_limited");
    health.stickyOnlyUntil = now + 1;
    expect(credentialSkipReason(health, 0, now)).toBe("sticky_only");
    health.rateLimitUntil = now + 1;
    expect(credentialSkipReason(health, 0, now)).toBe("rate_limited");
    health.cooldownUntil = now + 1;
    expect(credentialSkipReason(health, 0, now)).toBe("cooling");
    health.quarantineUntil = now + 1;
    expect(credentialSkipReason(health, 0, now)).toBe("quarantined");
  });
});

describe("credential selection policy", () => {
  const now = 1_000;

  it("treats a candidate as usable only when health blocks lifted and its window has room", () => {
    expect(credentialCandidateUsable({ blockedUntil: 0, rateLimitUntil: 0 }, 0)).toBe(true);
    expect(credentialCandidateUsable({ blockedUntil: 1, rateLimitUntil: 0 }, 0)).toBe(false);
    expect(credentialCandidateUsable({ blockedUntil: 0, rateLimitUntil: 1 }, 0)).toBe(false);
  });

  it("scores order, in-flight load, recent history and the active bonus", () => {
    expect(credentialCandidateScore(candidate("a"), now)).toBe(11_000);
    expect(credentialCandidateScore(candidate("a", { active: false }), now)).toBe(10_000);
    expect(credentialCandidateScore(candidate("a", { order: 1 }), now)).toBe(10_500);
    expect(credentialCandidateScore(candidate("a", {
      health: { ...createCredentialHealth(), inFlight: 2 }
    }), now)).toBe(10_840);
    const failed = {
      ...createCredentialHealth(),
      failures: 1,
      lastResultAt: now,
      lastFirstTokenMs: 250
    };
    // Error rate 1.0 -> 60 points, first token 250ms -> 3 points.
    expect(credentialCandidateScore(candidate("a", { health: failed }), now)).toBe(11_000 - 63);
  });

  it("prefers a usable pin even when it is sticky-only, and drops a blocked pin", () => {
    const other = candidate("b");
    const stickyOnly = candidate("a", { order: 5, stickyOnly: true });
    expect(selectCredentialCandidate([stickyOnly, other], { stickyId: "a", now, random: () => 0 }))
      .toEqual({ candidate: stickyOnly, outcome: "sticky" });
    const blocked = candidate("a", { order: 5, blockedUntil: now + 1 });
    const picked = selectCredentialCandidate([blocked, other], { stickyId: "a", now, random: () => 0 });
    expect(picked?.candidate.id).toBe("b");
    expect(picked?.outcome).toBe("priority");
  });

  it("compares priority tiers inside one group and skips sticky-only keys", () => {
    const blockedHigh = candidate("a", { group: "g1", priority: 10, blockedUntil: now + 1 });
    const low = candidate("b", { group: "g1", priority: 0, order: 1 });
    const peer = candidate("c", { group: "g2", priority: 0, order: 0 });
    // g1's blocked top tier falls back to its own next tier without suppressing g2.
    expect(selectCredentialCandidate([blockedHigh, low, peer], { now, random: () => 0 })?.candidate.id)
      .toBe("c");

    const stickyOnly = candidate("a", { group: "g1", priority: 10, stickyOnly: true });
    const fallback = candidate("b", { group: "g1", priority: 0 });
    expect(selectCredentialCandidate([stickyOnly, fallback], { now, random: () => 0 })?.candidate.id)
      .toBe("b");
  });

  it("keeps rotation order outside the top-K window and draws spread siblings by weight", () => {
    const first = candidate("a", { order: 0 });
    const second = candidate("b", { order: 1 });
    for (const roll of [0, 0.5, 0.99]) {
      expect(selectCredentialCandidate([first, second], { now, random: () => roll })?.candidate.id)
        .toBe("a");
    }

    const loaded = candidate("a", { health: { ...createCredentialHealth(), inFlight: 1 } });
    const idle = candidate("b");
    // Idle weight 81, loaded weight 1: mid rolls pick the idle key, a roll in
    // the loaded key's tail still reaches it.
    expect(selectCredentialCandidate([loaded, idle], { now, random: () => 0.5 })?.candidate.id)
      .toBe("b");
    expect(selectCredentialCandidate([loaded, idle], { now, random: () => 0.99 })?.candidate.id)
      .toBe("a");
  });

  it("expires recent history penalties and falls back to the earliest unblock", () => {
    const recentlyFailed = candidate("a", {
      health: { ...createCredentialHealth(), successes: 1, failures: 10, transientFailures: 2, lastResultAt: 900 }
    });
    const fresh = candidate("b");
    for (const roll of [0, 0.5, 0.99]) {
      expect(selectCredentialCandidate([recentlyFailed, fresh], { now, random: () => roll })?.candidate.id)
        .toBe("b");
    }
    expect(selectCredentialCandidate([recentlyFailed, fresh], {
      now: 900 + 60_001,
      random: () => 0
    })?.candidate.id).toBe("a");

    const soon = candidate("a", { blockedUntil: 1_500 });
    const later = candidate("b", { order: 1, blockedUntil: 2_000 });
    const recovering = selectCredentialCandidate([later, soon], { now, random: () => 0 });
    expect(recovering?.candidate.id).toBe("a");
    expect(recovering?.outcome).toBe("recovering");
  });
});
