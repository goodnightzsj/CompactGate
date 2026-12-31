import { describe, expect, it } from "vitest";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import type {
  CompactGateConfig,
  KeyAdmissionPolicy,
  SavedConfigProfile,
  UpstreamApiKey
} from "../src/shared/types.js";

function admission(overrides: Partial<KeyAdmissionPolicy> = {}): KeyAdmissionPolicy {
  return { max_in_flight: 1, max_pending: 1, max_wait_ms: 5_000, ...overrides };
}

function key(
  id: string,
  label: string,
  apiKey: string,
  limits?: KeyAdmissionPolicy
): UpstreamApiKey {
  return { id, label, api_key: apiKey, enabled: true, ...(limits ? { admission: limits } : {}) };
}

function codexProfile(id: string, name: string, keys: UpstreamApiKey[], baseUrl = "https://api.example.test/v1"): SavedConfigProfile {
  return {
    id,
    name,
    created_at: "2026-06-06T00:00:00.000Z",
    updated_at: "2026-06-06T00:00:00.000Z",
    config: {
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        base_url: baseUrl,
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

describe("Primary admission", () => {
  it("admits up to the per-key limit, queues FIFO, rejects when full and releases on recordResult", async () => {
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", admission())
    ]));
    const state = new PrimaryFailoverState({ now: () => 0, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    expect(first.keyAdmission).toEqual(admission());
    expect(await state.admitSelection(first, false, { remainingMs: 5_000 })).toBe("acquired");
    expect(state.snapshot(config).candidates[0].in_flight).toBe(1);

    const second = state.preview(config, { model: "gpt-request" });
    const waiting = state.admitSelection(second, false, { remainingMs: 5_000 });
    expect(state.pendingAdmission(second.candidateId!)).toBe(1);
    const third = state.preview(config, { model: "gpt-request" });
    await expect(state.admitSelection(third, false, { remainingMs: 5_000 }))
      .rejects.toMatchObject({ code: "admission_queue_full", status: 429 });
    expect(state.snapshot(config).candidates[0].in_flight).toBe(1);

    state.recordResult(first, null);
    await expect(waiting).resolves.toBe("acquired");
    expect(state.pendingAdmission(second.candidateId!)).toBe(0);
    expect(state.snapshot(config).candidates[0].in_flight).toBe(1);

    state.recordResult(second, null);
    expect(state.snapshot(config).candidates[0].in_flight).toBe(0);
  });

  it("marks queued selections stale when admission is invalidated or the candidate set changes", async () => {
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", admission({ max_pending: 2 }))
    ]));
    const state = new PrimaryFailoverState({ now: () => 0, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    await state.admitSelection(first, false, { remainingMs: 5_000 });
    const second = state.preview(config, { model: "gpt-request" });
    const invalidated = state.admitSelection(second, false, { remainingMs: 5_000 });
    state.invalidateAdmission();
    await expect(invalidated).resolves.toBe("stale");
    expect(state.snapshot(config).candidates[0].in_flight).toBe(1);

    const third = state.preview(config, { model: "gpt-request" });
    const changedConfig = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", admission({ max_pending: 2 }))
    ], "https://api2.example.test/v1"));
    const reconfigured = state.admitSelection(third, false, { remainingMs: 5_000 });
    state.preview(changedConfig, { model: "gpt-request" });
    await expect(reconfigured).resolves.toBe("stale");

    state.recordResult(first, null);
    const fresh = state.preview(changedConfig, { model: "gpt-request" });
    expect(await state.admitSelection(fresh, false, { remainingMs: 5_000 })).toBe("acquired");
    state.recordResult(fresh, null);
  });

  it("supports runtime no-profile pool admission keyed by the top enabled key", async () => {
    const config: CompactGateConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      primary: {
        ...structuredClone(DEFAULT_CONFIG.primary),
        api_key: "",
        api_key_env: "",
        api_keys: [key("k1", "alpha", "sk-1", admission())]
      }
    };
    const state = new PrimaryFailoverState({ now: () => 0, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    expect(first.keyId).toBe("k1");
    expect(first.keyAdmission).toEqual(admission());
    expect(await state.admitSelection(first, false, { remainingMs: 5_000 })).toBe("acquired");
    const second = state.preview(config, { model: "gpt-request" });
    const waiting = state.admitSelection(second, false, { remainingMs: 5_000 });
    const third = state.preview(config, { model: "gpt-request" });
    await expect(state.admitSelection(third, false, { remainingMs: 5_000 }))
      .rejects.toMatchObject({ code: "admission_queue_full" });
    state.recordResult(first, null);
    await expect(waiting).resolves.toBe("acquired");
    state.recordResult(second, null);
  });

  it("rejects queued waiters on shutdown and enforces the remaining request budget", async () => {
    const config = configWithProfile(codexProfile("codex-a", "Codex A", [
      key("k1", "alpha", "sk-1", admission({ max_pending: 2 }))
    ]));
    const state = new PrimaryFailoverState({ now: () => 0, random: () => 0 });
    const first = state.preview(config, { model: "gpt-request" });
    await state.admitSelection(first, false, { remainingMs: 5_000 });
    const queued = state.preview(config, { model: "gpt-request" });
    const waiting = state.admitSelection(queued, false, { remainingMs: 5_000 });
    const exhausted = state.preview(config, { model: "gpt-request" });
    await expect(state.admitSelection(exhausted, false, { remainingMs: 0 }))
      .rejects.toMatchObject({ code: "admission_timeout", status: 429 });

    state.closeAdmission();
    await expect(waiting).rejects.toMatchObject({ code: "admission_closed", status: 503 });
    const afterClose = state.preview(config, { model: "gpt-request" });
    await expect(state.admitSelection(afterClose, false, { remainingMs: 5_000 }))
      .rejects.toMatchObject({ code: "admission_closed" });
    // The already active request still releases normally after shutdown starts.
    state.recordResult(first, null);
    expect(state.snapshot(config).candidates[0].in_flight).toBe(0);
  });
});

describe("Claude admission", () => {
  const headers = { "x-claude-code-session-id": "session-1" };

  it("admits, queues FIFO, rejects full queues and releases on recordResult", async () => {
    const config = claudeConfig([key("k1", "alpha", "sk-1", admission())]);
    const state = new ClaudeKeyPoolState({ now: () => 0, random: () => 0.5 });
    const first = await state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    expect(first.status).toBe("selected");
    const firstSelection = first.status === "selected" ? first.selection! : null;
    expect(firstSelection?.keyId).toBe("k1");

    const waiting = state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    expect(state.pendingAdmission("claude-profile", "k1")).toBe(1);
    await expect(state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 }))
      .rejects.toMatchObject({ code: "admission_queue_full", status: 429 });

    state.recordResult(firstSelection, null);
    const second = await waiting;
    expect(second.status).toBe("selected");
    const secondSelection = second.status === "selected" ? second.selection! : null;
    expect(secondSelection?.keyId).toBe("k1");
    expect(state.pendingAdmission("claude-profile", "k1")).toBe(0);
    state.recordResult(secondSelection, null);
  });

  it("returns stale when invalidated or the key is removed, then selects from fresh config", async () => {
    const config = claudeConfig([
      key("k1", "alpha", "sk-1", admission({ max_pending: 2 })),
      key("k2", "beta", "sk-2")
    ]);
    const state = new ClaudeKeyPoolState({ now: () => 0, random: () => 0.5 });
    const first = await state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    const firstSelection = first.status === "selected" ? first.selection! : null;

    const queued = state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    state.invalidateAdmission();
    await expect(queued).resolves.toEqual({ status: "stale" });

    const queuedAgain = state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    const withoutKey = claudeConfig([key("k2", "beta", "sk-2")]);
    state.select(withoutKey, "claude-profile", headers, false, "claude-a");
    await expect(queuedAgain).resolves.toEqual({ status: "stale" });

    state.recordResult(firstSelection, null);
    const fresh = await state.selectAdmitted(withoutKey, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    expect(fresh.status).toBe("selected");
    if (fresh.status === "selected") {
      expect(fresh.selection?.keyId).toBe("k2");
      state.recordResult(fresh.selection, null);
    }
  });

  it("rejects queued waiters on shutdown and enforces the remaining request budget", async () => {
    const config = claudeConfig([key("k1", "alpha", "sk-1", admission({ max_pending: 2 }))]);
    const state = new ClaudeKeyPoolState({ now: () => 0, random: () => 0.5 });
    const first = await state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    const firstSelection = first.status === "selected" ? first.selection! : null;
    const waiting = state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 });
    await expect(state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 0 }))
      .rejects.toMatchObject({ code: "admission_timeout", status: 429 });

    state.closeAdmission();
    await expect(waiting).rejects.toMatchObject({ code: "admission_closed", status: 503 });
    await expect(state.selectAdmitted(config, "claude-profile", headers, "claude-a", { remainingMs: 5_000 }))
      .rejects.toMatchObject({ code: "admission_closed" });
    state.recordResult(firstSelection, null);
    expect(state.pendingAdmission("claude-profile", "k1")).toBe(0);
  });
});
