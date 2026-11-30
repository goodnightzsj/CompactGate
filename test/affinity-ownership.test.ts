import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { PrimaryStickinessStore } from "../src/server/primary-failover-stickiness.js";
import { normalizeRequestContext } from "../src/server/primary-failover-context.js";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import type { PrimaryRouteSelection } from "../src/server/primary-failover-types.js";

for (const key of ["sessionKey", "compactionStateKey"] as const) {
  it.each(["refresh", "aba", "expire-rebind", "expire-empty", "evict-rebind"] as const)(
    `protects ${key} ownership across %s`, mode => {
      const store = new PrimaryStickinessStore(1);
      const context = normalizeRequestContext({ [key]: "same" });
      let now = 0;
      const selection: PrimaryRouteSelection = { config: DEFAULT_CONFIG, profileId: "C", profileName: "C",
        keyId: null, keyLabel: null, candidateId: "C", generation: 0, healthVersion: 0, healthFailures: 0, context };
      const success = (owner: string, owners = store.captureOwners(context)) =>
        store.rememberResponse(selection, { status: 200, errorSummary: null }, now, owner, true, owners);
      success("A");
      const oldOwners = store.captureOwners(context);
      if (mode === "aba") { success("B"); success("A"); }
      if (mode === "refresh") { now++; success("A"); }
      if (mode.startsWith("expire")) {
        now = 3 * 60 * 60_000;
        if (mode === "expire-rebind") success("A");
      }
      if (mode === "evict-rebind") {
        const other = { ...selection, context: normalizeRequestContext({ [key]: "other" }) };
        store.rememberResponse(other, { status: 200, errorSummary: null }, now, "B", true, store.captureOwners(other.context));
        success("A");
      }
      success("C", oldOwners);
      expect(store.findProfileId(context)).toBe(mode === "refresh" || mode === "expire-empty" ? "C" : "A");
    });
}

it.each(["refresh", "aba", "expire-rebind", "expire-empty"] as const)("protects Claude session ownership across %s", mode => {
  let now = 0;
  const state = new ClaudeKeyPoolState({ now: () => now, random: () => 0 });
  const config = structuredClone(DEFAULT_CONFIG);
  config.claude.primary.api_key = "";
  config.claude.primary.api_key_env = "";
  const keys = ["A", "B", "C"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true }));
  const headers = { "x-session-id": "same" };
  const select = (id: string) => {
    config.claude.primary.rotation_opt_out = true;
    config.claude.primary.api_keys = [keys.find(key => key.id === id)!, ...keys.filter(key => key.id !== id)];
    const selected = state.select(config, "profile", headers)!;
    expect(selected.keyId).toBe(id);
    return selected;
  };
  const success = (id: string) => state.recordResult(select(id), { status: 200, responseHeaders: {} });
  success("A");
  const old = select("C");
  if (mode === "aba") { success("B"); success("A"); }
  if (mode === "refresh") { now++; success("A"); }
  if (mode.startsWith("expire")) {
    now = 31 * 60_000;
    if (mode === "expire-rebind") success("A");
  }
  state.recordResult(old, { status: 200, responseHeaders: {} });
  config.claude.primary.rotation_opt_out = false;
  expect(state.select(config, "profile", headers, false)?.keyId).toBe(mode === "refresh" || mode === "expire-empty" ? "C" : "A");
});
