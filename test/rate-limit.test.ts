import { describe, expect, it } from "vitest";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import { KeyRateLimiter, KeyRateLimitError } from "../src/server/rate-limit.js";
import type {
  CompactGateConfig,
  KeyAdmissionPolicy,
  KeyRateLimitPolicy,
  SavedConfigProfile,
  UpstreamApiKey
} from "../src/shared/types.js";

function admission(overrides: Partial<KeyAdmissionPolicy> = {}): KeyAdmissionPolicy {
  return { max_in_flight: 1, max_pending: 0, max_wait_ms: 1_000, ...overrides };
}

function rateLimit(overrides: Partial<KeyRateLimitPolicy> = {}): KeyRateLimitPolicy {
  return { max_requests: 1, window_ms: 1_000, ...overrides };
}

function key(
  id: string,
  label: string,
  apiKey: string,
  options: { admission?: KeyAdmissionPolicy; rateLimit?: KeyRateLimitPolicy } = {}
): UpstreamApiKey {
  return {
    id,
    label,
    api_key: apiKey,
    enabled: true,
    ...(options.admission ? { admission: options.admission } : {}),
    ...(options.rateLimit ? { rate_limit: options.rateLimit } : {})
  };
}

function codexProfile(id: string, name: string, keys: UpstreamApiKey[]): SavedConfigProfile {
  return {
    id,
    name,
    created_at: "2026-06-06T00:00:00.000Z",
    updated_at: "2026-06-06T00:00:00.000Z",
    config: {
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        base_url: "https://api.example.test/v1",
        api_key: "",
        api_keys: keys
      },
      compact: structuredClone(DEFAULT_CONFIG.compact)
    }
  };
}

function configWithProfile(profile: SavedConfigProfile): CompactGateConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    profile_scopes: {
      codex: { profiles: [profile], active_profile_id: profile.id },
      claude: { profiles: [], active_profile_id: null }
    }
  };
}

function claudeConfig(pool: UpstreamApiKey[]): CompactGateConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.claude.primary.api_keys = pool;
  return config;
}

describe("KeyRateLimiter", () => {
  it("enforces a sliding window and reports the wait until the oldest request expires", () => {
    const limiter = new KeyRateLimiter(() => 0);
    const instance = {};
    const policy = rateLimit({ max_requests: 2, window_ms: 1_000 });
    limiter.consume(instance, policy, "alpha", 0);
    limiter.consume(instance, policy, "alpha", 400);
    let thrown: unknown;
    try {
      limiter.consume(instance, policy, "alpha", 500);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(KeyRateLimitError);
    expect(thrown).toMatchObject({
      code: "rate_limit_exceeded",
      type: "rate_limit_error",
      status: 429,
      retryAfterMs: 500,
      retryAfterSeconds: 1,
      policy
    });
    expect((thrown as Error).message).toContain('Key "alpha" exceeded local rate limit');
    expect(limiter.retryAfterMs(instance, policy, 500)).toBe(500);
    expect(limiter.status(instance, policy, 500)).toEqual({ used: 2, remaining: 0, resetAt: 1_000 });
    expect(limiter.status(instance, policy, 1_000)).toEqual({ used: 1, remaining: 1, resetAt: 1_400 });
    limiter.consume(instance, policy, "alpha", 1_000);
    limiter.consume(instance, policy, "alpha", 1_400);
    expect(() => limiter.consume(instance, policy, "alpha", 1_401)).toThrowError(KeyRateLimitError);
  });
});

describe("Primary rate limits", () => {
  it("rejects over-limit reservations without touching health or consuming admission slots", () => {
    let now = 0;
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", { rateLimit: rateLimit() })
    ]));
    const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    expect(first.keyRateLimit).toEqual(rateLimit());
    state.reserveSelection(first, false);
    const second = state.preview(config, { model: "gpt-request" });
    expect(() => state.reserveSelection(second, false)).toThrowError(KeyRateLimitError);
    state.recordResult(first, null);
    const snapshot = state.snapshot(config);
    expect(snapshot.candidates[0]).toMatchObject({
      in_flight: 0,
      successes: 0,
      failures: 0,
      rate_limit: rateLimit()
    });
    now = 1_000;
    const third = state.preview(config, { model: "gpt-request" });
    state.reserveSelection(third, false);
    state.recordResult(third, null);
  });

  it("does not leak in-flight load when admission reservation hits the rate limit", async () => {
    let now = 0;
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", {
        admission: admission({ max_in_flight: 2 }),
        rateLimit: rateLimit()
      })
    ]));
    const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    expect(await state.admitSelection(first, false, { remainingMs: 1_000 })).toBe("acquired");
    state.recordResult(first, null);
    const second = state.preview(config, { model: "gpt-request" });
    await expect(state.admitSelection(second, false, { remainingMs: 1_000 }))
      .rejects.toMatchObject({ code: "rate_limit_exceeded", status: 429 });
    expect(state.snapshot(config).candidates[0]).toMatchObject({ in_flight: 0, failures: 0 });
    now = 1_000;
    const third = state.preview(config, { model: "gpt-request" });
    expect(await state.admitSelection(third, false, { remainingMs: 1_000 })).toBe("acquired");
    state.recordResult(third, null);
  });

  it("applies runtime no-profile rate limits with and without admission", async () => {
    let now = 0;
    const config: CompactGateConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        api_key: "",
        api_key_env: "",
        api_keys: [key("k1", "alpha", "sk-1", { rateLimit: rateLimit() })]
      }
    };
    const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    expect(first).toMatchObject({ keyId: "k1", keyLabel: "alpha", keyRateLimit: rateLimit() });
    state.reserveSelection(first, false);
    const second = state.preview(config, { model: "gpt-request" });
    expect(() => state.reserveSelection(second, false)).toThrowError(KeyRateLimitError);
    now = 1_000;
    const third = state.preview(config, { model: "gpt-request" });
    state.reserveSelection(third, false);

    now = 0;
    const admittedConfig: CompactGateConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        api_key: "",
        api_key_env: "",
        api_keys: [key("k1", "alpha", "sk-1", {
          admission: admission(),
          rateLimit: rateLimit()
        })]
      }
    };
    const admittedState = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const admittedFirst = admittedState.preview(admittedConfig, { model: "gpt-request" });
    expect(await admittedState.admitSelection(admittedFirst, false, { remainingMs: 1_000 })).toBe("acquired");
    admittedState.recordResult(admittedFirst, null);
    const admittedSecond = admittedState.preview(admittedConfig, { model: "gpt-request" });
    await expect(admittedState.admitSelection(admittedSecond, false, { remainingMs: 1_000 }))
      .rejects.toMatchObject({ code: "rate_limit_exceeded" });
    now = 1_000;
    const admittedThird = admittedState.preview(admittedConfig, { model: "gpt-request" });
    expect(await admittedState.admitSelection(admittedThird, false, { remainingMs: 1_000 })).toBe("acquired");
    admittedState.recordResult(admittedThird, null);
  });
});

describe("rate limit aware pool selection", () => {
  it("routes Primary automatic selection to the next free key and falls back after a sticky key is limited", () => {
    let now = 0;
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", { rateLimit: rateLimit() }),
      key("k2", "beta", "sk-2", { rateLimit: rateLimit() })
    ]));
    const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const context = { model: "gpt-request", sessionKey: "session-1" };
    const first = state.preview(config, context);
    expect(first.keyId).toBe("k1");
    state.reserveSelection(first, true);
    state.recordResult(first, null);

    const second = state.preview(config, context);
    expect(second.keyId).toBe("k2");
    expect(second.reason).not.toBe("sticky");
    expect(second.skipped).toEqual([
      { candidateId: "codex-a#k1", keyId: "k1", keyLabel: "alpha", reason: "local_rate_limited" }
    ]);
    state.reserveSelection(second, true);
    state.recordResult(second, null);

    const snapshot = state.snapshot(config);
    expect(snapshot.candidates.map((candidate) => ({
      key: candidate.key_id,
      used: candidate.rate_limit_usage?.used,
      remaining: candidate.rate_limit_usage?.remaining,
      resetAt: candidate.rate_limit_usage?.reset_at
    }))).toEqual([
      { key: "k1", used: 1, remaining: 0, resetAt: "1970-01-01T00:00:01.000Z" },
      { key: "k2", used: 1, remaining: 0, resetAt: "1970-01-01T00:00:01.000Z" }
    ]);

    const third = state.preview(config, context);
    expect(() => state.reserveSelection(third, true)).toThrowError(KeyRateLimitError);
    now = 1_000;
    const recovered = state.preview(config, context);
    expect(recovered).toMatchObject({ keyId: "k2", reason: "sticky" });
    state.reserveSelection(recovered, true);
    state.recordResult(recovered, null);
  });

  it("keeps fixed and forced Primary selections fixed even when locally rate limited", async () => {
    let now = 0;
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", { rateLimit: rateLimit() }),
      key("k2", "beta", "sk-2", { rateLimit: rateLimit() })
    ]));
    const fixed = structuredClone(config);
    fixed.primary_failover.auto_schedule = false;
    const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const first = state.preview(fixed, { model: "gpt-request" });
    expect(first.keyId).toBe("k1");
    state.reserveSelection(first, false);
    state.recordResult(first, null);
    const second = state.preview(fixed, { model: "gpt-request" });
    expect(second.keyId).toBe("k1");
    expect(() => state.reserveSelection(second, false)).toThrowError(KeyRateLimitError);

    const forcedState = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    forcedState.forceNextProfileSelection(config, "codex-a");
    const forced = forcedState.preview(config, { model: "gpt-request" });
    forcedState.reserveSelection(forced, false);
    forcedState.recordResult(forced, null);
    forcedState.forceNextProfileSelection(config, "codex-a");
    const forcedAgain = forcedState.preview(config, { model: "gpt-request" });
    expect(forcedAgain.reason).toBe("forced_profile");
    expect(() => forcedState.reserveSelection(forcedAgain, false)).toThrowError(KeyRateLimitError);
  });
});

describe("rate limit aware admission", () => {
  it("rejects a rate-limited Primary admission request before queueing behind an in-flight request", async () => {
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", {
        admission: admission({ max_in_flight: 1, max_pending: 1, max_wait_ms: 200 }),
        rateLimit: rateLimit({ max_requests: 1, window_ms: 60_000 })
      })
    ]));
    const state = new PrimaryFailoverState({ now: () => 0, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    expect(await state.admitSelection(first, false, { remainingMs: 1_000 })).toBe("acquired");
    const second = state.preview(config, { model: "gpt-request" });
    await expect(state.admitSelection(second, false, { remainingMs: 1_000 }))
      .rejects.toMatchObject({ code: "rate_limit_exceeded" });
    expect(state.pendingAdmission(second.candidateId!)).toBe(0);
    state.recordResult(first, null);
  });

  it("rejects a rate-limited Claude admission request before queueing behind an in-flight request", async () => {
    const config = claudeConfig([key("c1", "claude-alpha", "sk-1", {
      admission: admission({ max_in_flight: 1, max_pending: 1, max_wait_ms: 200 }),
      rateLimit: rateLimit({ max_requests: 1, window_ms: 60_000 })
    })]);
    const pool = new ClaudeKeyPoolState({ now: () => 0, random: () => 0 });
    const events: Array<{ type: string }> = [];
    const first = await pool.selectAdmitted(config, null, {}, "claude-x", {
      remainingMs: 1_000,
      onAdmissionEvent: (event) => events.push(event)
    });
    expect(first.status).toBe("selected");
    if (first.status !== "selected") return;
    await expect(pool.selectAdmitted(config, null, {}, "claude-x", {
      remainingMs: 1_000,
      onAdmissionEvent: (event) => events.push(event)
    })).rejects.toMatchObject({ code: "rate_limit_exceeded" });
    expect(events.some((event) => event.type === "rate_limited")).toBe(true);
    expect(pool.pendingAdmission(null, "c1")).toBe(0);
    pool.recordResult(first.selection, null);
  });
});

describe("Claude rate limits", () => {
  it("rejects over-limit selections before incrementing in-flight load and recovers after the window", () => {
    let now = 0;
    const config = claudeConfig([key("c1", "claude-alpha", "sk-1", { rateLimit: rateLimit() })]);
    const pool = new ClaudeKeyPoolState({ now: () => now, random: () => 0 });
    const first = pool.select(config, null, {}, true, "claude-x");
    expect(first).not.toBeNull();
    pool.recordResult(first, null);
    expect(() => pool.select(config, null, {}, true, "claude-x")).toThrowError(KeyRateLimitError);
    const snapshot = pool.snapshot(config);
    expect(snapshot.profiles[0].keys[0]).toMatchObject({
      in_flight: 0,
      successes: 0,
      failures: 0,
      rate_limit: rateLimit()
    });
    now = 1_000;
    const next = pool.select(config, null, {}, true, "claude-x");
    expect(next).not.toBeNull();
    pool.recordResult(next, null);
  });

  it("emits a rate_limited event through admitted selection without leaking admission load", async () => {
    let now = 0;
    const config = claudeConfig([key("c1", "claude-alpha", "sk-1", {
      admission: admission({ max_in_flight: 2 }),
      rateLimit: rateLimit()
    })]);
    const pool = new ClaudeKeyPoolState({ now: () => now, random: () => 0 });
    const events: Array<{ type: string }> = [];
    const first = await pool.selectAdmitted(config, null, {}, "claude-x", {
      remainingMs: 1_000,
      onAdmissionEvent: (event) => events.push(event)
    });
    expect(first.status).toBe("selected");
    if (first.status !== "selected") return;
    pool.recordResult(first.selection, null);
    await expect(pool.selectAdmitted(config, null, {}, "claude-x", {
      remainingMs: 1_000,
      onAdmissionEvent: (event) => events.push(event)
    })).rejects.toMatchObject({ code: "rate_limit_exceeded", status: 429 });
    expect(events.some((event) => event.type === "rate_limited")).toBe(true);
    expect(pool.snapshot(config).profiles[0].keys[0]).toMatchObject({ in_flight: 0, failures: 0 });
    now = 1_000;
    const third = await pool.selectAdmitted(config, null, {}, "claude-x", {
      remainingMs: 1_000,
      onAdmissionEvent: (event) => events.push(event)
    });
    expect(third.status).toBe("selected");
    if (third.status === "selected") pool.recordResult(third.selection, null);
  });

  it("routes Claude selection across free keys and falls back when a pinned key is limited", () => {
    let now = 0;
    const config = claudeConfig([
      key("c1", "claude-alpha", "sk-1", { rateLimit: rateLimit() }),
      key("c2", "claude-beta", "sk-2", { rateLimit: rateLimit() })
    ]);
    const pool = new ClaudeKeyPoolState({ now: () => now, random: () => 0 });
    const headers = { "x-claude-code-session-id": "session-1" };
    const success = { status: 200, responseHeaders: {} };
    const first = pool.select(config, null, headers, true, "claude-x");
    expect(first?.keyId).toBe("c1");
    pool.recordResult(first, success);

    const second = pool.select(config, null, headers, true, "claude-x");
    expect(second?.keyId).toBe("c2");
    expect(second?.reason).not.toBe("session_pin");
    expect(second?.skipped).toEqual([
      { keyId: "c1", keyLabel: "claude-alpha", reason: "local_rate_limited" }
    ]);
    pool.recordResult(second, success);

    expect(pool.snapshot(config).profiles[0].keys.map((item) => ({
      key: item.key_id,
      used: item.rate_limit_usage?.used,
      remaining: item.rate_limit_usage?.remaining,
      resetAt: item.rate_limit_usage?.reset_at
    }))).toEqual([
      { key: "c1", used: 1, remaining: 0, resetAt: "1970-01-01T00:00:01.000Z" },
      { key: "c2", used: 1, remaining: 0, resetAt: "1970-01-01T00:00:01.000Z" }
    ]);

    expect(() => pool.select(config, null, headers, true, "claude-x")).toThrowError(KeyRateLimitError);
    now = 1_000;
    const recovered = pool.select(config, null, headers, true, "claude-x");
    expect(recovered).toMatchObject({ keyId: "c2", reason: "session_pin" });
    pool.recordResult(recovered, success);
  });
});
