import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { CompactionBridgeStore, UnresolvedCompactionStateError, synthesizeAssistantMessage } from "../src/server/compaction-bridge.js";
import { buildPrimaryOpenAiProxyPlan } from "../src/server/openai-proxy-plan.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import { encodeCompactGateCompactionSummary } from "../src/server/protocol-conversion.js";
import { rememberProviderCheckpoint, restoreProviderCheckpoint } from "../src/server/provider-state-checkpoints.js";
import { ProviderStateRecoveryStore } from "../src/server/provider-state-recovery-store.js";
import type { ProviderStateFidelity } from "../src/server/provider-state-portability.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";
import type { UpstreamProtocol } from "../src/shared/types.js";

const user = { type: "message", role: "user", content: "The region is eu-west-2." };
const kept = { type: "message", role: "assistant", content: "Remembered." };
const opaque = { type: "compaction", encrypted_content: "synthetic-opaque-first" };
const readable = { type: "compaction", encrypted_content: encodeCompactGateCompactionSummary("The new task label is Aurora.") };
const tail = { type: "message", role: "user", content: "Continue." };

function save(store: ProviderStateRecoveryStore, mode: "remote_v1" | "remote_v2", fidelity: ProviderStateFidelity,
  requestInput: unknown[], output: unknown[], clientInput = requestInput) {
  const result: BufferedUpstreamResult = {
    status: 200, responseBody: Buffer.from(JSON.stringify({ status: "completed", output })),
    responseHeaders: { "content-type": "application/json" }, responseBodyTruncated: false,
    errorSummary: null, firstTokenMs: null, streamSummary: null, clientDisconnectPhase: "none"
  };
  expect(rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration,
    conversationHash: "session", retentionHours: 1, mode, requestFidelity: fidelity, result,
    requestBody: Buffer.from(JSON.stringify({ store: false, input: requestInput })),
    clientRequestBody: Buffer.from(JSON.stringify({ store: false, input: clientInput })) })).toBe(true);
}

function plan(store: ProviderStateRecoveryStore, protocol: UpstreamProtocol, input: unknown[]) {
  const config = structuredClone(DEFAULT_CONFIG);
  config.primary.upstream_protocol = protocol;
  return buildPrimaryOpenAiProxyPlan({ config, url: new URL("http://fixture.invalid/v1/responses"),
    endpoint: "/responses", headers: {}, rawBody: Buffer.from(JSON.stringify({ store: false, model: "synthetic", input })),
    compactionBridge: new CompactionBridgeStore(), primaryFailover: new PrimaryFailoverState(),
    restoreCompaction: body => restoreProviderCheckpoint(store, "session", body, 1) });
}

it.each((["remote_v1", "remote_v2"] as const).flatMap(mode =>
  (["exact", "summary", "degraded"] as const).flatMap(fidelity =>
    (["openai_chat", "anthropic_messages"] as const).map(protocol => ({ mode, fidelity, protocol })))))
  ("combines $mode windows with a readable tail without upgrading $fidelity through $protocol", ({ mode, fidelity, protocol }) => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ProviderStateRecoveryStore(db);
      store.configureRetention(1);
      save(store, mode, fidelity, mode === "remote_v1" ? [user, kept] : [user], [kept, opaque]);
      const window = mode === "remote_v1" ? [kept, opaque] : [user, kept, opaque];
      const result = plan(store, protocol, [...window, readable, tail]);
      expect(JSON.parse(result.responsesRequestBody!.toString()).input)
        .toEqual([user, kept, synthesizeAssistantMessage(readable.encrypted_content), tail]);
      expect(result.recoveredContextFidelity).toBe(fidelity === "degraded" ? "degraded" : "summary");
      expect(result.compactBridgeReplacements).toBe(2);
    } finally { db.close(); }
  });

it.each((["remote_v1", "remote_v2"] as const).flatMap(mode =>
  ["changed-content", "changed-order", "unknown-tail"].map(scenario => ({ mode, scenario }))))
  ("keeps $mode recovery guards for $scenario with a missing latest checkpoint", ({ mode, scenario }) => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ProviderStateRecoveryStore(db);
      store.configureRetention(1);
      save(store, mode, "exact", mode === "remote_v1" ? [user, kept] : [user], [kept, opaque]);
      const window: unknown[] = mode === "remote_v1" ? [kept, opaque] : [user, kept, opaque];
      if (scenario === "changed-content") window[0] = { ...kept, content: "Changed history." };
      if (scenario === "changed-order") window.unshift(tail);
      const last = scenario === "unknown-tail" ? { type: "compaction", encrypted_content: "synthetic-unknown" } : readable;
      const input = [...window, last, tail];
      if (scenario === "unknown-tail") {
        const restored = restoreProviderCheckpoint(store, "session", Buffer.from(JSON.stringify({ input })), 1);
        expect(JSON.parse(restored!.body.toString()).input).toEqual([user, kept, last, tail]);
      }
      expect(() => plan(store, "openai_chat", input)).toThrow(UnresolvedCompactionStateError);
    } finally { db.close(); }
  });

it.each((["openai_chat", "anthropic_messages"] as const).flatMap(protocol =>
  [null, undefined].map(encryptedContent => ({ protocol, encryptedContent }))))
  ("rejects malformed compaction tails after recovery through $protocol: $encryptedContent", ({ protocol, encryptedContent }) => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ProviderStateRecoveryStore(db);
      store.configureRetention(1);
      save(store, "remote_v2", "exact", [user], [opaque]);
      const malformed = { type: "compaction", encrypted_content: encryptedContent };
      expect(() => plan(store, protocol, [opaque, malformed, tail])).toThrow(UnresolvedCompactionStateError);
    } finally { db.close(); }
  });

it("does not bypass a conflicting newest checkpoint or downgrade an unused summary", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    store.configureRetention(1);
    save(store, "remote_v2", "exact", [user], [opaque], [readable]);
    const result = plan(store, "openai_chat", [readable, opaque, tail]);
    expect(result.recoveredContextFidelity).toBe("exact");
    expect(JSON.parse(result.responsesRequestBody!.toString()).input).toEqual([user, tail]);
    save(store, "remote_v2", "exact", [user], [readable], [kept]);
    expect(() => plan(store, "openai_chat", [readable, opaque, tail])).not.toThrow();
    expect(restoreProviderCheckpoint(store, "session",
      Buffer.from(JSON.stringify({ input: [opaque, readable, tail] })), 1)).toBeNull();
  } finally { db.close(); }
});
