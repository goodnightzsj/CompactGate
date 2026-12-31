import { describe, expect, it } from "vitest";
import {
  CredentialGate,
  credentialHealthState,
  createCredentialHealth
} from "../src/server/credential-scheduling.js";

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
});
