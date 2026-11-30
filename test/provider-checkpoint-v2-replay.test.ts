import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { rememberProviderCheckpoint, restoreProviderCheckpoint } from "../src/server/provider-state-checkpoints.js";
import { ProviderStateRecoveryStore, recoveryHash } from "../src/server/provider-state-recovery-store.js";
import { stripResponsesInputItemIds } from "../src/server/host-quirks.js";
import { stripCompactionItemIds } from "../src/server/provider-state-portability.js";
import { runProviderStateMigration } from "../src/server/provider-state-migration.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";

function response(status: number, body: unknown): BufferedUpstreamResult {
  return { status, responseBody: Buffer.from(JSON.stringify(body)), responseHeaders: { "content-type": "application/json" },
    responseBodyTruncated: false, errorSummary: status === 200 ? null : "Rejected provider state", firstTokenMs: 1,
    streamSummary: null, clientDisconnectPhase: "none" };
}

it.each(["exact", "degraded"] as const)("separates the client prefix from recovered history with %s fidelity", fidelity => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    store.configureRetention(1);
    const original = { type: "compaction", encrypted_content: "synthetic-old" };
    const compact = { type: "compaction", encrypted_content: "synthetic-new" };
    const user = { type: "message", role: "user", content: "Recovered history" };
    expect(rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration,
      conversationHash: "session", retentionHours: 1,
      requestBody: Buffer.from(JSON.stringify({ input: [user] })), requestFidelity: fidelity,
      clientRequestBody: Buffer.from(JSON.stringify({ input: [original] })),
      result: response(200, { output: [compact] }), mode: "remote_v2" })).toBe(true);
    const restored = restoreProviderCheckpoint(store, "session", Buffer.from(JSON.stringify({ input: [original, compact] })), 1);
    expect(restored?.fidelity).toBe(fidelity);
    expect(JSON.parse(restored!.body.toString()).input).toEqual([user]);
    expect(restoreProviderCheckpoint(store, "session", Buffer.from(JSON.stringify({ input: [user, compact] })), 1)).toBeNull();
  } finally { db.close(); }
});

it.each(["exact", "host-cleaned", "cropped", "changed-id", "changed-content", "changed-call", "changed-order",
  "stored", "reference", "untyped-reference", "local-shell", "mcp", "legacy-exact", "legacy-cleaned"])(
  "validates the full V2 prefix after %s replay", scenario => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ProviderStateRecoveryStore(db);
      store.configureRetention(1);
      const user = { type: "message", role: "user", content: "The region is eu-west-2." };
      const call = { type: "function_call", id: "fc_saved", call_id: "call_saved", name: "lookup", arguments: "{}" };
      const answer = scenario === "local-shell" ? { type: "local_shell_call_output", id: "shell_saved", output: "42" }
        : scenario === "mcp" ? { type: "mcp_approval_request", id: "approval_saved", name: "lookup", arguments: "{}" } : call;
      const compact = { type: "compaction", encrypted_content: "synthetic-v2-state" };
      const tail = { type: "message", role: "user", content: "What region?" };
      expect(rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration,
        conversationHash: "session", retentionHours: 1, requestBody: Buffer.from(JSON.stringify({ store: false, input: [user] })),
        result: response(200, { status: "completed", output: [answer, compact] }), mode: "remote_v2" })).toBe(true);
      if (scenario.startsWith("legacy")) {
        db.exec("UPDATE provider_state_checkpoints SET snapshot=json_remove(snapshot, '$.replayPrefixHashes')");
      }
      const replay: Record<string, unknown> = { ...answer };
      if (!["exact", "legacy-exact"].includes(scenario)) delete replay.id;
      if (scenario === "changed-id") replay.id = "fc_other";
      if (scenario === "changed-content") replay.arguments = '{"changed":true}';
      if (scenario === "changed-call") replay.call_id = "call_other";
      const prefix: unknown[] = scenario === "cropped" ? [] : [user, replay];
      if (scenario === "changed-order") prefix.reverse();
      const input = [...prefix, compact, tail];
      if (scenario === "reference") input.push({ type: "item_reference", id: "fc_saved" });
      if (scenario === "untyped-reference") input.push({ id: "fc_saved" });
      const restored = restoreProviderCheckpoint(new ProviderStateRecoveryStore(db), "session",
        Buffer.from(JSON.stringify({ store: scenario === "stored", input })), 1);
      if (["exact", "host-cleaned", "cropped", "legacy-exact"].includes(scenario)) {
        expect(restored).not.toBeNull();
        expect(JSON.parse(restored!.body.toString()).input).toEqual([user,
          { type: call.type, call_id: call.call_id, name: call.name, arguments: call.arguments }, tail]);
      } else expect(restored).toBeNull();
    } finally { db.close(); }
  }
);

it.each(["host", "compaction", "both"])("matches only recorded %s ID cleanup across successive V2 checkpoints", cleanup => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    store.configureRetention(1);
    const user = { type: "message", role: "user", content: "original context" };
    const answer = { type: "message", id: "msg_saved", role: "assistant", content: "remembered" };
    const compact1 = { type: "compaction", id: "cmp_first", encrypted_content: "synthetic-first" };
    const compact2 = { type: "compaction", id: "cmp_second", encrypted_content: "synthetic-second" };
    const save = (input: unknown[], output: unknown[]) => rememberProviderCheckpoint({ store,
      checkpointGeneration: store.checkpointGeneration, conversationHash: "session", retentionHours: 1,
      requestBody: Buffer.from(JSON.stringify({ store: false, input })), result: response(200, { output }), mode: "remote_v2" });
    expect(save([user], [compact1])).toBe(true);
    expect(save([compact1], [answer, compact2])).toBe(true);
    let body: Buffer = Buffer.from(JSON.stringify({ store: false, input: [compact1, answer, compact2] }));
    if (cleanup !== "compaction") body = stripResponsesInputItemIds(body);
    if (cleanup !== "host") body = stripCompactionItemIds(body).body;
    const restored = restoreProviderCheckpoint(store, "session", body, 1);
    expect(restored).not.toBeNull();
    expect(JSON.parse(restored!.body.toString()).input).toEqual([user, { type: answer.type, role: answer.role, content: answer.content }]);
  } finally { db.close(); }
});

it.each([null, [null], ["not-a-hash"], Array(4).fill("a".repeat(64))].map(replayPrefixHashes => ({ replayPrefixHashes })))
  ("rejects corrupt persisted replay hashes: $replayPrefixHashes", ({ replayPrefixHashes }) => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    const key = recoveryHash("session", "state");
    store.rememberCheckpoint(key, { window: [], history: [], fidelity: "exact", prefixHash: "a".repeat(64) }, 1);
    db.prepare("UPDATE provider_state_checkpoints SET snapshot=?").run(JSON.stringify({
      window: [], history: [], fidelity: "exact", prefixHash: "a".repeat(64), replayPrefixHashes
    }));
    expect(() => store.findCheckpoint(key, 1)).toThrow("Invalid persisted provider-state checkpoint.");
  } finally { db.close(); }
});

it.each(["invalid_responses_request", "invalid_encrypted_content"].flatMap(code =>
  ["prefix", "latest"].map(position => ({ code, position }))))("keeps full V2 history after $position ID repair: $code", async ({ code, position }) => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    store.configureRetention(1);
    const user = { type: "message", role: "user", content: "The original region is eu-west-2." };
    const middle = { type: "message", role: "user", content: "Remember next instruction." };
    const compact1 = { type: "compaction", id: "cmp_first", encrypted_content: "synthetic-v2-first" };
    const compact2 = { type: "compaction", id: "cmp_second", encrypted_content: "synthetic-v2-second" };
    const compact3 = { type: "compaction", id: "cmp_third", encrypted_content: "synthetic-v2-third" };
    const rejected = position === "prefix" ? compact1 : compact3;
    const tail = { type: "message", role: "user", content: "What region?" };
    const save = (input: unknown[], output: unknown[]) => rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration,
      conversationHash: "session", retentionHours: 1, requestBody: Buffer.from(JSON.stringify({ store: false, input })),
      result: response(200, { status: "completed", output }), mode: "remote_v2" });
    expect(save([user], [compact1])).toBe(true);
    expect(save([compact1, middle], [compact2])).toBe(true);
    expect(save([compact1, middle, compact2], [compact3])).toBe(true);
    const sent: Array<{ input: Array<{ encrypted_content?: string }> }> = [];
    const input = [compact1, middle, compact2, compact3, tail];
    const recovered = await runProviderStateMigration({
      canonicalBody: Buffer.from(JSON.stringify({ store: false, input })),
      targetStateDomain: "fixture", canReplay: () => true, startGenericRecovery: () => null,
      recoverCompaction: body => restoreProviderCheckpoint(store, "session", body, 1),
      send: async body => {
        sent.push(JSON.parse(body.toString()));
        if (sent.length === 1) return response(400, { error: { type: "invalid_request_error",
          message: `The encrypted content for item ${rejected.id} could not be verified.` } });
        if (code === "invalid_responses_request" && sent.length === 2) return response(400, { error: { code } });
        if (code === "invalid_encrypted_content" && sent.at(-1)?.input.some(item => item.encrypted_content === rejected.encrypted_content)) {
          return response(400, { error: { type: "invalid_request_error",
            message: `The encrypted content ${rejected.encrypted_content} could not be verified.` } });
        }
        return response(200, { status: "completed", output: [] });
      }
    });
    expect(sent[1].input).toEqual(input.map(item => item === rejected ? { type: rejected.type, encrypted_content: rejected.encrypted_content } : item));
    expect(recovered.result.status, JSON.stringify(sent)).toBe(200);
    expect(recovered.attempts.at(-1)?.compiled.fidelity).toBe("exact");
    expect(sent.at(-1)?.input).toEqual([user, middle, tail]);
  } finally { db.close(); }
});
