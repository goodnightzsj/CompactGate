import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import { profileConfigToRuntime } from "../src/server/config-profile-scope.js";
import { DIRECT_API_KEY_ID } from "../src/server/credentials.js";
import type { CompactGateConfig, SavedConfigProfile, UpstreamApiKey } from "../src/shared/types.js";

const HEADERS = { "x-claude-code-session-id": "session-1" };

describe("Claude key pool selection", () => {
  it.each([401, 429])("does not let an older success clear a newer %s verdict", (status) => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")], 1_000);
    const older = state.select(config, "claude-a", HEADERS)!;
    const newer = state.select(config, "claude-a", HEADERS)!;
    state.recordResult(newer, { status, responseHeaders: { "retry-after": "600" } });
    const blocked = state.blockState("claude-a", "k1");
    state.recordResult(older, { status: 200, responseHeaders: {} });
    expect(state.blockState("claude-a", "k1")).toBe(blocked);
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");
  });

  it.each(["replace", "disable", "remove"])("rejects old results after %s and restoration of the same key", (mode) => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")]);
    const original = structuredClone(config);
    const older = state.select(config, "claude-a", HEADERS)!;
    if (mode === "replace") config.claude.primary.api_keys![0].api_key = "synthetic-new";
    else if (mode === "disable") config.claude.primary.api_keys![0].enabled = false;
    else config.claude.primary.api_keys!.shift();
    state.select(config, "claude-a", HEADERS);
    state.select(original, "claude-a", HEADERS);
    state.recordResult(older, { status: 401, responseHeaders: {} });
    expect(state.blockState("claude-a", "k1")).toBeNull();
    expect(state.select(original, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("records failures for the default route without an active profile", () => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")]);
    expect(state.select(config, null, {})?.keyId).toBe("k1");
    state.recordResult(state.select(config, null, {}), { status: 401, responseHeaders: {} });
    expect(state.select(config, null, {})?.keyId).toBe("k2");
  });

  it.each(["upstream_stream_error", "upstream_stream_incomplete"] as const)("cools repeated HTTP 200 %s results", (streamOutcome) => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")]);
    for (let i = 0; i < 3; i++) {
      expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
      state.recordResult(state.select(config, "claude-a", HEADERS), { status: 200, responseHeaders: {}, streamOutcome,
        errorSummary: "Synthetic stream failure" });
    }
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");
  });

  it("does not cool a healthy key after client cancellations", () => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")]);
    for (let i = 0; i < 3; i++) {
      state.select(config, "claude-a", HEADERS);
      state.recordResult(state.select(config, "claude-a", HEADERS), { status: 502, responseHeaders: {},
        streamOutcome: "client_cancel", errorSummary: "Client disconnected before upstream response completed." });
    }
    expect(state.blockState("claude-a", "k1")).toBeNull();
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("forgets only a replaced credential and rejects its old completion", () => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")]);
    const older = state.select(config, "claude-a", HEADERS);
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    config.claude.primary.api_keys![0].api_key = "synthetic-replacement";
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
    expect(state.blockState("claude-a", "k1")).toBeNull();
    state.recordResult(older, { status: 401, responseHeaders: {} });
    expect(state.blockState("claude-a", "k1")).toBeNull();
    config.claude.primary.api_keys!.reverse();
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    config.claude.primary.api_keys!.reverse();
    state.select(config, "claude-a", HEADERS);
    expect(state.blockState("claude-a", "k2")).not.toBeNull();
  });

  it("falls through untouched for profiles without a pool", () => {
    const { state, config } = setup([]);

    expect(state.select(config, "claude-a", HEADERS)).toBeNull();
  });

  it("leads the pool with the route's own key and rotates onto the added ones", () => {
    // The regression this pins: adding keys in the Studio used to *replace* the
    // key already configured, because every scheduler read `api_keys` and
    // stopped there. The direct key is member #1, so fill_first burns it first.
    const { state, config } = setup([key("k1", "sk-added-1"), key("k2", "sk-added-2")]);
    config.claude.primary.api_key = "sk-original";

    const first = state.select(config, "claude-a", HEADERS);
    expect(first?.keyId).toBe(DIRECT_API_KEY_ID);
    expect(first?.apiKey).toBe("sk-original");

    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    const second = state.select(config, "claude-a", HEADERS);
    expect(second?.keyId).toBe("k1");
    expect(second?.apiKey).toBe("sk-added-1");
  });

  it("schedules the direct key alone against one added key", () => {
    // One stored entry plus the direct key is a two-key pool, not the
    // "pool of one falls through" case.
    const { state, config } = setup([key("k1", "sk-added")]);
    config.claude.primary.api_key = "sk-original";

    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe(DIRECT_API_KEY_ID);
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("serves the first fill_first key and rotates only on a verdict", () => {
    const { state, config } = setup([
      key("k1", "sk-1"),
      key("k2", "sk-2")
    ]);

    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
    // A second new session still lands on k1 — no verdict yet.
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");

    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");
  });

  it("cools a budget-exhausted 402 like an auth verdict", () => {
    // one-api's "Budget pool quota has been exhausted" 402 must rotate the key
    // off the draw — leaving it out pinned every request to the dead key
    // because no other branch ever quarantined it.
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 402, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");

    // With both keys blocked, a newly selected fallback can prove recovery.
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 200, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("cools on 429 per Retry-After and recovers after it", () => {
    const { state, config, advance } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    state.recordResult(state.select(config, "claude-a", HEADERS), {
      status: 429,
      responseHeaders: { "retry-after": "2" }
    });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");

    advance(2_100);
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it.each([
    { responseHeaders: { "retry-after-ms": "250", "retry-after": "3" }, delay: 250 },
    { responseHeaders: { "retry-after": "0.25" }, delay: 250 },
    { responseHeaders: { "retry-after": new Date(3_000).toUTCString() }, delay: 2_000 },
    { responseHeaders: { "retry-after-ms": "3600000" }, delay: 600_000 },
    { responseHeaders: { "retry-after": "0" }, delay: 60_000 },
    { responseHeaders: { "retry-after": "invalid" }, delay: 60_000 },
    { responseHeaders: {}, delay: 60_000 }
  ])("uses the shared Retry-After clock and backoff for $responseHeaders", ({ responseHeaders, delay }) => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")], 1_000);
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 429, responseHeaders });
    expect(state.blockState("claude-a", "k1")).toBe(1_000 + delay);
  });

  it("never disables on 429 — a fresh quota cools, not kills", () => {
    const { state, config, advance } = setup([key("k1", "sk-1"), key("k2", "sk-2")], 1_000);
    const start = Date.now;

    for (let index = 0; index < 3; index += 1) {
      state.recordResult(state.select(config, "claude-a", HEADERS), {
        status: 429,
        responseHeaders: { "retry-after": "2" }
      });
      advance(2_001);
      expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
    }
    void start;
  });

  it("spreads new sessions across a spread pool", () => {
    const { config } = setup([key("k1", "sk-1"), key("k2", "sk-2"), key("k3", "sk-3")]);
    config.claude.primary.key_strategy = "spread";

    const picks = new Set<string>();
    // Sweep the roll evenly so every key gets a turn.
    let roll = 0;
    for (let index = 0; index < 60; index += 1) {
      roll = (roll + 0.017) % 1;
      const state = new ClaudeKeyPoolState({ now: () => 0, random: () => roll });
      picks.add(state.select(config, "claude-a", {})?.keyId ?? "");
    }

    expect(picks.size).toBe(3);
  });

  it("draws spread keys by in-flight load instead of a blind roll", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.claude.primary.api_keys = [key("k1", "sk-1"), key("k2", "sk-2")];
    config.claude.primary.key_strategy = "spread";
    const state = new ClaudeKeyPoolState({ now: () => 1_000, random: () => 0.5 });
    // Equal keys split the draw by roll; 0.5 lands on the second key.
    const first = state.select(config, "claude-a", {})!;
    expect(first.keyId).toBe("k2");
    // While k2 is in flight, the same roll now prefers the idle k1 — the
    // weighted draw the Codex pool already used for spread siblings.
    const second = state.select(config, "claude-a", {})!;
    expect(second.keyId).toBe("k1");
    state.recordResult(first, null);
    state.recordResult(second, null);
  });

  it("keeps a session pinned to the key that served it", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    const first = state.select(config, "claude-a", HEADERS);
    expect(first?.keyId).toBe("k1");
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 200, responseHeaders: {} });

    // k1 is now cool for this session only; a fresh session still picks it.
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
    const fresh = state.select(config, "claude-a", { "x-claude-code-session-id": "session-2" });
    expect(fresh?.keyId).toBe("k1");

    // Kill k1; the pinned session must fall through to k2, then return after
    // the quarantine when the pin still points at a whole key.
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");
  });

  it.each([301, 302, 303, 304, 307, 308, 502])("cools repeated HTTP %i after three failures and recovers after the timer", status => {
    const { state, config, advance } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    state.recordResult(state.select(config, "claude-a", HEADERS), { status, responseHeaders: {} });
    state.recordResult(state.select(config, "claude-a", HEADERS), { status, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");

    state.recordResult(state.select(config, "claude-a", HEADERS), { status, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");

    advance(60_100);
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("ignores request-shape and model verdicts entirely", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 400, responseHeaders: {} });
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 404, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("resurrects a key on its first success", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    expect(state.blockState("claude-a", "k1")).not.toBeNull();
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");

    // With both keys blocked, a newly selected fallback can prove recovery.
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 200, responseHeaders: {} });
    expect(state.blockState("claude-a", "k1")).toBeNull();
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("floods back to the soonest-unblocking key when every key is out", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    // Both quarantined from the same instant — the fallback prefers the
    // earlier deadline, which is k1.
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it("honours rotation_opt_out, which the Claude scope stored but never read", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);
    config.claude.primary.rotation_opt_out = true;

    // A verdict against k1 would rotate a normal pool; opted out, the first
    // enabled key keeps carrying everything.
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
  });

  it.each([0, 0.99])("uses a recovered sticky-only key before a still-cooling key (first roll %s)", firstRoll => {
    const { config } = setup([key("k1", "synthetic-first"), key("k2", "synthetic-second")]);
    config.claude.primary.sticky_reserve_seconds = 30;
    const rolls = [firstRoll, 0.99 - firstRoll];
    let now = 1_000;
    const state = new ClaudeKeyPoolState({ now: () => now, random: () => rolls.shift() ?? 0 });
    for (const ms of [1000, 1500]) state.recordResult(state.select(config, "claude-a", {}), {
      status: 429, responseHeaders: { "retry-after-ms": String(ms) }
    });
    now += 1_100;
    expect(state.select(config, "claude-a", {})?.keyId).toBe("k1");
  });

  it("fixed selection overrides old session pins without erasing rotation health", () => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")]);
    config.claude.primary.key_strategy = "spread";
    const pinned = state.select(config, "claude-a", HEADERS);
    expect(pinned?.keyId).toBe("k2");
    state.recordResult(pinned, { status: 200, responseHeaders: {} });
    config.claude.primary.rotation_opt_out = true;
    for (const headers of [HEADERS, {}]) {
      const fixed = state.select(config, "claude-a", headers);
      expect(fixed?.keyId).toBe("k1");
      state.recordResult(fixed, { status: 429, responseHeaders: { "retry-after": "60" } });
    }
    const blocked = state.blockState("claude-a", "k1");
    expect(blocked).not.toBeNull();
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
    config.claude.primary.rotation_opt_out = false;
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k2");
    expect(state.select(config, "claude-a", {})?.keyId).toBe("k2");
    expect(state.blockState("claude-a", "k1")).toBe(blocked);
  });

  it("reserves a recovered key for its own sessions for sticky_reserve_seconds", () => {
    const { state, config, advance } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);
    config.claude.primary.sticky_reserve_seconds = 60;
    const otherSession = { "x-claude-code-session-id": "session-2" };

    // Pin session-1 to k1, then rate-limit it.
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 200, responseHeaders: {} });
    state.recordResult(state.select(config, "claude-a", HEADERS), {
      status: 429,
      responseHeaders: { "retry-after": "2" }
    });

    advance(2_100);
    // Cooldown over, reserve still running: the pinned session returns to k1
    // while a different session is kept off it.
    expect(state.select(config, "claude-a", HEADERS)?.keyId).toBe("k1");
    expect(state.select(config, "claude-a", otherSession)?.keyId).toBe("k2");

    advance(60_000);
    expect(state.select(config, "claude-a", otherSession)?.keyId).toBe("k1");
  });

  it("evicts expired session pins instead of holding them for the process life", () => {
    const { state, config, advance } = setup([key("k1", "sk-1"), key("k2", "sk-2")]);

    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 200, responseHeaders: {} });
    expect(state.stickinessSize()).toBe(1);

    // Past SESSION_STICKY_TTL_MS the pin is dropped on the next selection.
    advance(31 * 60 * 1000);
    state.select(config, "claude-a", { "x-claude-code-session-id": "session-9" });
    expect(state.stickinessSize()).toBe(0);
  });

  it("settles a selection only once and treats local completion as release only", () => {
    const { state, config } = setup([key("k1", "synthetic-1"), key("k2", "synthetic-2")]);
    const once = state.select(config, "claude-a", HEADERS);
    for (let index = 0; index < 3; index++) state.recordResult(once, { status: 502, responseHeaders: {} });
    expect(state.blockState("claude-a", "k1")).toBeNull();
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    state.recordResult(state.select(config, "claude-a", HEADERS), { status: 401, responseHeaders: {} });
    const local = state.select(config, "claude-a", HEADERS);
    const blocked = state.blockState("claude-a", "k1");
    state.recordResult(local, null);
    state.recordResult(local, { status: 200, responseHeaders: {} });
    expect(state.blockState("claude-a", "k1")).toBe(blocked);
    expect(state.stickinessSize()).toBe(0);
  });
});

describe("ClaudeKeyPoolState.resetKey", () => {
  it("resets one key's health in place while keeping sticky pins and in-flight load", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")], 1_000);
    const failed = state.select(config, null, HEADERS)!;
    expect(failed.keyId).toBe("k1");
    state.recordResult(failed, { status: 401, responseHeaders: {} });
    const succeeded = state.select(config, null, HEADERS)!;
    expect(succeeded.keyId).toBe("k2");
    state.recordResult(succeeded, { status: 200, responseHeaders: {}, firstTokenMs: 42 });
    const pending = state.select(config, null, { "x-claude-code-session-id": "session-2" })!;
    expect(pending.keyId).toBe("k2");

    let snapshot = state.snapshot(config);
    expect(snapshot.profiles[0].keys[0]).toMatchObject({
      state: "quarantined", failures: 1, auth_failures: 1
    });
    expect(snapshot.profiles[0].keys[1]).toMatchObject({
      state: "healthy", successes: 1, sticky_sessions: 1, in_flight: 1, last_first_token_ms: 42
    });

    expect(state.resetKey(config, null, "k1", "health")).toEqual({
      health_reset: true,
      stickiness_cleared: 0
    });
    snapshot = state.snapshot(config);
    expect(snapshot.profiles[0].keys[0]).toMatchObject({
      state: "healthy",
      successes: 0,
      failures: 0,
      auth_failures: 0,
      quota_failures: 0,
      rate_limit_failures: 0,
      transient_failures: 0,
      cooldown_until: null,
      quarantine_until: null,
      rate_limit_until: null,
      sticky_only_until: null,
      last_result_at: null,
      last_first_token_ms: null
    });
    expect(snapshot.profiles[0].keys[1]).toMatchObject({
      successes: 1,
      sticky_sessions: 1,
      in_flight: 1
    });
    state.recordResult(pending, null);
    expect(state.snapshot(config).profiles[0].keys[1].in_flight).toBe(0);
  });

  it("clears rate-limit and sticky-only blocks with health reset", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")], 1_000);
    config.claude.primary.sticky_reserve_seconds = 60;
    state.recordResult(state.select(config, null, HEADERS), {
      status: 429,
      responseHeaders: { "retry-after": "2" }
    });
    expect(state.snapshot(config).profiles[0].keys[0]).toMatchObject({
      state: "rate_limited",
      rate_limit_failures: 1
    });
    expect(state.resetKey(config, null, "k1", "health")).toEqual({
      health_reset: true,
      stickiness_cleared: 0
    });
    expect(state.snapshot(config).profiles[0].keys[0]).toMatchObject({
      state: "healthy",
      failures: 0,
      rate_limit_failures: 0,
      rate_limit_until: null,
      sticky_only_until: null
    });
  });

  it("clears only the selected key's sticky pins and reports the count", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    const profileA = claudeProfile("claude-a", "Claude A", [key("a1", "sk-a1")]);
    const profileB = claudeProfile("claude-b", "Claude B", [key("b1", "sk-b1")]);
    config.profile_scopes = {
      codex: { profiles: [], active_profile_id: null },
      claude: { profiles: [profileA, profileB], active_profile_id: "claude-a" }
    };
    const runtimeA = profileConfigToRuntime(profileA.config);
    const runtimeB = profileConfigToRuntime(profileB.config);
    const state = new ClaudeKeyPoolState({ now: () => 1_000, random: () => 0.5 });
    for (const session of ["session-a1", "session-a2"]) {
      const selected = state.select(runtimeA, "claude-a", { "x-claude-code-session-id": session })!;
      state.recordResult(selected, { status: 200, responseHeaders: {} });
    }
    const selectedB = state.select(runtimeB, "claude-b", { "x-claude-code-session-id": "session-b" })!;
    state.recordResult(selectedB, { status: 200, responseHeaders: {} });

    let snapshot = state.snapshot(config);
    expect(snapshot.profiles[0].keys[0].sticky_sessions).toBe(2);
    expect(snapshot.profiles[1].keys[0].sticky_sessions).toBe(1);

    expect(state.resetKey(config, "claude-a", "a1", "stickiness")).toEqual({
      health_reset: false,
      stickiness_cleared: 2
    });
    snapshot = state.snapshot(config);
    expect(snapshot.profiles[0].keys[0]).toMatchObject({ sticky_sessions: 0, successes: 2, state: "healthy" });
    expect(snapshot.profiles[1].keys[0].sticky_sessions).toBe(1);
  });

  it("returns null for unknown profiles or keys and for the default route under an active profile", () => {
    const { state, config } = setup([key("k1", "sk-1")]);
    expect(state.resetKey(config, "missing", "k1", "health")).toBeNull();
    expect(state.resetKey(config, null, "missing", "stickiness")).toBeNull();
    expect(state.resetKey(config, null, "k1", "health")).toEqual({
      health_reset: false,
      stickiness_cleared: 0
    });

    const profileConfig = structuredClone(DEFAULT_CONFIG);
    const profileA = claudeProfile("claude-a", "Claude A", [key("a1", "sk-a1")]);
    profileConfig.profile_scopes = {
      codex: { profiles: [], active_profile_id: null },
      claude: { profiles: [profileA], active_profile_id: "claude-a" }
    };
    expect(state.resetKey(profileConfig, null, "a1", "health")).toBeNull();
    expect(state.resetKey(profileConfig, "claude-a", "missing", "health")).toBeNull();
    expect(state.resetKey(profileConfig, "claude-a", "a1", "health")).toEqual({
      health_reset: false,
      stickiness_cleared: 0
    });
  });
});

describe("ClaudeKeyPoolState.previewKey", () => {
  it("previews the selected key without reserving load, touching health or pins", () => {
    const { state, config } = setup([
      { id: "k1", label: "主密钥", api_key: "sk-synthetic-1", enabled: true, priority: 10 },
      { id: "k2", label: "备用", api_key: "sk-synthetic-2", enabled: true, priority: 0 }
    ], 1_000);
    const before = state.snapshot(config);
    expect(state.previewKey(config, null, HEADERS)).toEqual({
      keyId: "k1",
      keyLabel: "主密钥",
      reason: "priority_fill"
    });
    expect(state.snapshot(config)).toEqual(before);
    expect(state.stickinessSize()).toBe(0);
  });

  it("follows session pins, rotation opt-out and blocked keys", () => {
    const { state, config } = setup([
      { id: "k1", label: "主密钥", api_key: "sk-synthetic-1", enabled: true, priority: 10 },
      { id: "k2", label: "备用", api_key: "sk-synthetic-2", enabled: true, priority: 0 }
    ], 1_000);
    state.recordResult(state.select(config, null, HEADERS), { status: 200, responseHeaders: {} });
    expect(state.previewKey(config, null, HEADERS)).toMatchObject({ keyId: "k1", reason: "session_pin" });

    config.claude.primary.rotation_opt_out = true;
    expect(state.previewKey(config, null, HEADERS)).toMatchObject({ keyId: "k1", reason: "rotation_opt_out" });
    config.claude.primary.rotation_opt_out = false;

    state.recordResult(state.select(config, null, { "x-claude-code-session-id": "other" }), {
      status: 401,
      responseHeaders: {}
    });
    expect(state.previewKey(config, null, HEADERS)).toEqual({
      keyId: "k2",
      keyLabel: "备用",
      reason: "priority_fill",
      skipped: [{ keyId: "k1", keyLabel: "主密钥", reason: "quarantined" }]
    });
  });

  it("returns null for an unpooled direct credential", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.claude.primary.api_key = "sk-direct";
    config.claude.primary.api_key_env = "";
    config.claude.primary.api_keys = [];
    const state = new ClaudeKeyPoolState({ now: () => 0 });
    expect(state.previewKey(config, null, {})).toBeNull();
  });
});

describe("ClaudeKeyPoolState.schedulingEvents", () => {
  it("records resets newest-first with resolved key labels", () => {
    const { state, config, advance } = setup([
      { id: "k1", label: "主密钥", api_key: "sk-synthetic-1", enabled: true, priority: 10 },
      { id: "k2", label: "备用", api_key: "sk-synthetic-2", enabled: true, priority: 0 }
    ], 1_000);
    const ok = { status: 200, responseHeaders: {} };
    state.recordResult(state.select(config, null, HEADERS), ok);
    advance(1_000);
    expect(state.resetKey(config, null, "k1", "health")).toEqual({ health_reset: true, stickiness_cleared: 0 });
    advance(1_000);
    state.recordResult(state.select(config, null, HEADERS), ok);
    advance(1_000);
    expect(state.resetKey(config, null, "k1", "stickiness")).toEqual({ health_reset: false, stickiness_cleared: 1 });

    expect(state.schedulingEvents(config).map((event) => ({
      at: event.at,
      kind: event.kind,
      profile: event.profile_name,
      target: event.target_label,
      scope: event.reset_scope,
      health: event.health_reset,
      sticky: event.stickiness_cleared
    }))).toEqual([
      {
        at: new Date(4_000).toISOString(),
        kind: "key_reset",
        profile: null,
        target: "主密钥",
        scope: "stickiness",
        health: false,
        sticky: 1
      },
      {
        at: new Date(2_000).toISOString(),
        kind: "key_reset",
        profile: null,
        target: "主密钥",
        scope: "health",
        health: true,
        sticky: 0
      }
    ]);
  });

  it("records state transitions with reasons and ignores unchanged results", () => {
    const { state, config } = setup([
      { id: "k1", label: "主密钥", api_key: "sk-synthetic-1", enabled: true },
      { id: "k2", label: "备用", api_key: "sk-synthetic-2", enabled: true }
    ], 1_000);
    state.recordResult(state.select(config, null, HEADERS), { status: 401, responseHeaders: {} });
    state.recordResult(state.select(config, null, HEADERS), { status: 429, responseHeaders: {} });
    config.claude.primary.rotation_opt_out = true;
    state.recordResult(state.select(config, null, HEADERS), { status: 200, responseHeaders: {} });

    const transitions = state.schedulingEvents(config).filter((event) => event.kind === "state_changed");
    expect(transitions.map((event) => ({
      target: event.target_label,
      from: event.from_state,
      to: event.to_state,
      reason: event.reason
    }))).toEqual([
      { target: "主密钥", from: "quarantined", to: "healthy", reason: "success" },
      { target: "备用", from: "healthy", to: "rate_limited", reason: "rate_limit" },
      { target: "主密钥", from: "healthy", to: "quarantined", reason: "auth" }
    ]);

    state.recordResult(state.select(config, null, HEADERS), { status: 200, responseHeaders: {} });
    expect(state.schedulingEvents(config).filter((event) => event.kind === "state_changed")).toHaveLength(3);
  });
});

describe("ClaudeKeyPoolState.snapshot", () => {
  it("reports the default route and healthy keys without creating state", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")], 1_000);
    const snapshot = state.snapshot(config);

    expect(snapshot.active_profile_id).toBeNull();
    expect(snapshot.active_profile_name).toBeNull();
    expect(snapshot.long_context_bytes).toBe(0);
    expect(snapshot.scenes).toHaveLength(6);
    expect(snapshot.scenes[0]).toEqual({
      scene: "default",
      profile_id: null,
      profile_name: null,
      model: null,
      effective_profile_id: null,
      effective_profile_name: null
    });
    expect(snapshot.profiles).toHaveLength(1);
    expect(snapshot.profiles[0]).toMatchObject({
      profile_id: null,
      profile_name: null,
      active: true,
      key_strategy: "fill_first",
      rotation_opt_out: false,
      sticky_reserve_seconds: 0
    });
    expect(snapshot.profiles[0].keys).toEqual([
      {
        key_id: "k1", key_label: "", is_direct: false, priority: 0, state: "healthy",
        in_flight: 0, sticky_sessions: 0, successes: 0, failures: 0, auth_failures: 0,
        quota_failures: 0, rate_limit_failures: 0, transient_failures: 0,
        cooldown_until: null, quarantine_until: null, rate_limit_until: null, sticky_only_until: null,
        last_result_at: null, last_first_token_ms: null
      },
      {
        key_id: "k2", key_label: "", is_direct: false, priority: 0, state: "healthy",
        in_flight: 0, sticky_sessions: 0, successes: 0, failures: 0, auth_failures: 0,
        quota_failures: 0, rate_limit_failures: 0, transient_failures: 0,
        cooldown_until: null, quarantine_until: null, rate_limit_until: null, sticky_only_until: null,
        last_result_at: null, last_first_token_ms: null
      }
    ]);
    expect(state.snapshot(config)).toEqual(snapshot);
  });

  it("tracks per-key health, sticky sessions, deadlines and in-flight load", () => {
    const { state, config } = setup([key("k1", "sk-1"), key("k2", "sk-2")], 1_000);
    const first = state.select(config, null, HEADERS)!;
    expect(first.keyId).toBe("k1");
    state.recordResult(first, { status: 401, responseHeaders: {} });

    let snapshot = state.snapshot(config);
    expect(snapshot.profiles[0].keys[0]).toMatchObject({
      state: "quarantined",
      failures: 1,
      auth_failures: 1,
      successes: 0,
      last_result_at: new Date(1_000).toISOString(),
      quarantine_until: new Date(1_000 + 30 * 60 * 1000).toISOString()
    });
    expect(snapshot.profiles[0].keys[1]).toMatchObject({ state: "healthy", failures: 0 });

    const second = state.select(config, null, HEADERS)!;
    expect(second.keyId).toBe("k2");
    state.recordResult(second, { status: 200, responseHeaders: {}, firstTokenMs: 42 });
    const pending = state.select(config, null, HEADERS)!;
    expect(pending.keyId).toBe("k2");
    snapshot = state.snapshot(config);
    expect(snapshot.profiles[0].keys[1]).toMatchObject({
      state: "healthy",
      successes: 1,
      failures: 0,
      sticky_sessions: 1,
      in_flight: 1,
      last_first_token_ms: 42,
      last_result_at: new Date(1_000).toISOString()
    });
    state.recordResult(pending, null);
    expect(state.snapshot(config).profiles[0].keys[1].in_flight).toBe(0);
  });

  it("tracks rate-limit cooldowns and the sticky-only zone", () => {
    const { state, config, advance } = setup([key("k1", "sk-1"), key("k2", "sk-2")], 1_000);
    config.claude.primary.sticky_reserve_seconds = 60;
    state.recordResult(state.select(config, null, HEADERS), {
      status: 429,
      responseHeaders: { "retry-after": "2" }
    });

    let k1 = state.snapshot(config).profiles[0].keys[0];
    expect(k1).toMatchObject({
      state: "rate_limited",
      failures: 1,
      rate_limit_failures: 1,
      rate_limit_until: new Date(1_000 + 2_000).toISOString(),
      sticky_only_until: new Date(1_000 + 2_000 + 60_000).toISOString()
    });
    advance(2_000);
    k1 = state.snapshot(config).profiles[0].keys[0];
    expect(k1.state).toBe("sticky_only");
    expect(k1.rate_limit_until).toBeNull();
    advance(60_000);
    k1 = state.snapshot(config).profiles[0].keys[0];
    expect(k1.state).toBe("healthy");
    expect(k1.sticky_only_until).toBeNull();
  });

  it("lists Claude profiles, active flags and scene routing", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.claude.long_context_bytes = 4096;
    const profileA = claudeProfile("claude-a", "Claude A", [key("a1", "sk-a1")]);
    const profileB = claudeProfile("claude-b", "Claude B", [key("b1", "sk-b1"), key("b2", "sk-b2")]);
    config.profile_scopes = {
      codex: { profiles: [], active_profile_id: null },
      claude: { profiles: [profileA, profileB], active_profile_id: "claude-a" }
    };
    config.claude.scene_map.background = { profile_id: "claude-b", model: "haiku-model" };
    config.claude.scene_map.thinking = { profile_id: "", model: "think-model" };
    const state = new ClaudeKeyPoolState({ now: () => 1_000, random: () => 0.5 });

    const snapshot = state.snapshot(config);
    expect(snapshot.active_profile_id).toBe("claude-a");
    expect(snapshot.active_profile_name).toBe("Claude A");
    expect(snapshot.long_context_bytes).toBe(4096);
    expect(snapshot.scenes.find((scene) => scene.scene === "default")).toEqual({
      scene: "default",
      profile_id: null,
      profile_name: null,
      model: null,
      effective_profile_id: "claude-a",
      effective_profile_name: "Claude A"
    });
    expect(snapshot.scenes.find((scene) => scene.scene === "background")).toEqual({
      scene: "background",
      profile_id: "claude-b",
      profile_name: "Claude B",
      model: "haiku-model",
      effective_profile_id: "claude-b",
      effective_profile_name: "Claude B"
    });
    expect(snapshot.scenes.find((scene) => scene.scene === "thinking")).toMatchObject({
      profile_id: null,
      model: "think-model",
      effective_profile_id: "claude-a",
      effective_profile_name: "Claude A"
    });
    expect(snapshot.profiles.map((profile) => ({
      id: profile.profile_id,
      name: profile.profile_name,
      active: profile.active,
      keys: profile.keys.map((item) => item.key_id)
    }))).toEqual([
      { id: "claude-a", name: "Claude A", active: true, keys: ["a1"] },
      { id: "claude-b", name: "Claude B", active: false, keys: ["b1", "b2"] }
    ]);

    const runtimeB = profileConfigToRuntime(profileB.config);
    state.recordResult(state.select(runtimeB, "claude-b", HEADERS), { status: 401, responseHeaders: {} });
    const after = state.snapshot(config);
    expect(after.profiles[0].keys[0].state).toBe("healthy");
    expect(after.profiles[1].keys[0]).toMatchObject({ state: "quarantined", auth_failures: 1 });
    expect(after.profiles[1].keys[1].state).toBe("healthy");
  });
});

function claudeProfile(id: string, name: string, pool: UpstreamApiKey[]): SavedConfigProfile {
  const claude = structuredClone(DEFAULT_CONFIG.claude);
  claude.primary.api_key = "";
  claude.primary.api_key_env = "";
  claude.primary.api_keys = pool;
  return {
    id,
    name,
    created_at: "2026-12-29T00:00:00.000Z",
    updated_at: "2026-12-29T00:00:00.000Z",
    config: { claude }
  };
}

function key(id: string, apiKey: string): UpstreamApiKey {
  return { id, label: "", api_key: apiKey, enabled: true };
}

function setup(
  pool: UpstreamApiKey[],
  startNow = 0
): { state: ClaudeKeyPoolState; config: CompactGateConfig; advance: (ms: number) => void } {
  let now = startNow;
  const config: CompactGateConfig = structuredClone(DEFAULT_CONFIG);
  config.claude.primary.api_keys = pool;
  return {
    state: new ClaudeKeyPoolState({
      now: () => now,
      // Deterministic mid-range roll so spread tests never land on a boundary.
      random: () => 0.5
    }),
    config,
    advance: (ms: number) => {
      now += ms;
    }
  };
}
