import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { completedResponseOutput, confirmedWindowEvidenceKey, rememberProviderCheckpoint, restoreProviderCheckpoint } from "../src/server/provider-state-checkpoints.js";
import { ProviderStateRecoveryStore, recoveryHash } from "../src/server/provider-state-recovery-store.js";
import { createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";

const numbers = "[9007199254740993,0.1234567890123456789,1e400,1e-400,-0]";
const equivalent = "[9007199254740993.0,1234567890123456789e-19,10e399,10e-401,-0.0]";
const tool = (values: string, id = ',"id":"fc_saved"') =>
  `{"type":"function_call"${id},"name":"lookup","call_id":"call_saved","arguments":{"values":${values}}}`;
const schema = `{"type":"additional_tools","tools":[{"type":"function","name":"lookup","parameters":{"enum":${numbers}}}]}`;
const compact = '{"type":"compaction","encrypted_content":"opaque-synthetic-numbers"}';
const request = (input: string) => Buffer.from(`{"store":false,"input":[${input}]}`);
function response(output: string): BufferedUpstreamResult {
  return { status: 200, responseBody: Buffer.from(`{"id":"resp_saved","status":"completed","output":[${output}]}`),
    responseHeaders: { "content-type": "application/json" }, responseBodyTruncated: false,
    errorSummary: null, firstTokenMs: 1, streamSummary: null, clientDisconnectPhase: "none" };
}

it.each((["remote_v1", "remote_v2"] as const).flatMap(mode =>
  ["exact", "equivalent", "changed", "host-cleaned"].map(replay => ({ mode, replay }))))(
  "preserves numeric history and validates $mode / $replay", ({ mode, replay }) => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ProviderStateRecoveryStore(db);
      store.configureRetention(1);
      expect(rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration,
        conversationHash: "session", retentionHours: 1, mode, requestBody: request(schema),
        result: response(`${tool(numbers)},${compact}`) })).toBe(true);
      const snapshot = String(db.prepare("SELECT snapshot FROM provider_state_checkpoints WHERE key=?")
        .get(recoveryHash("complete-input-v1", recoveryHash("session", "opaque-synthetic-numbers")))!.snapshot);
      expect(snapshot).toContain(`"enum":${numbers}`);
      expect(snapshot).toContain(`"values":${numbers}`);
      const values = replay === "changed" ? numbers.replace("9007199254740993", "9007199254740992")
        : replay === "equivalent" ? equivalent : numbers;
      const follow = request(`${mode === "remote_v2" ? schema + "," : ""}${tool(values, replay === "host-cleaned" ? "" : undefined)},${compact},` +
        '{"type":"message","role":"user","content":"Continue."}');
      const restored = restoreProviderCheckpoint(new ProviderStateRecoveryStore(db), "session", follow, 1);
      if (replay === "changed") expect(restored).toBeNull();
      else {
        expect(restored?.fidelity).toBe("exact");
        const wire = restored!.body.toString();
        expect(wire).toContain(`"enum":${numbers}`);
        if (mode === "remote_v2") expect(wire).toContain(`"values":${numbers}`);
        expect(wire).not.toContain("opaque-synthetic-numbers");
        expect(JSON.parse(wire).input).toHaveLength(mode === "remote_v1" ? 2 : 3);
      }
    } finally { db.close(); }
  }
);

it.each(["json", "sse"])("retains exact output numbers in a %s continuation checkpoint", async format => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    const result = response(tool(numbers));
    if (format === "sse") {
      result.responseHeaders = { "content-type": "text/event-stream" };
      result.responseBody = Buffer.from(`data: {"type":"response.output_item.done","output_index":0,"item":${tool(numbers)}}\n\n` +
        `data: {"type":"response.completed","response":${result.responseBody.toString()}}\n\n`);
      const observer = createOpenAiStreamObserver(result.responseHeaders)!;
      observer.observe(result.responseBody);
      result.streamSummary = await observer.finish();
    }
    expect(rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration,
      conversationHash: "session", retentionHours: 1, mode: "remote_v2", requestBody: request(schema), result })).toBe(true);
    const restored = restoreProviderCheckpoint(new ProviderStateRecoveryStore(db), "session",
      Buffer.from('{"previous_response_id":"resp_saved","input":[]}'), 1);
    expect(restored?.fidelity).toBe("exact");
    expect(restored!.body.toString()).toContain(`"values":${numbers}`);
    expect(restored!.body.toString()).toContain(`"enum":${numbers}`);
  } finally { db.close(); }
});

it.each(["equivalent", "changed", "invalid-index"])("checks exact numeric SSE snapshots: %s", async scenario => {
  const values = scenario === "equivalent" ? equivalent : scenario === "changed"
    ? numbers.replace("9007199254740993", "9007199254740992") : numbers;
  const result = response(tool(values));
  result.responseHeaders = { "content-type": "text/event-stream" };
  result.responseBody = Buffer.from(`data: {"type":"response.output_item.done","output_index":${scenario === "invalid-index" ? '"0"' : 0},"item":${tool(numbers)}}\n\n` +
    `data: {"type":"response.completed","response":${result.responseBody.toString()}}\n\n`);
  const observer = createOpenAiStreamObserver(result.responseHeaders)!;
  observer.observe(result.responseBody);
  result.streamSummary = await observer.finish();
  const output = completedResponseOutput(result);
  if (scenario === "equivalent") expect(JSON.stringify(output)).toContain(`"values":${equivalent}`);
  else expect(output).toBeNull();
});

it("binds confirmed windows to exact numeric values while accepting equivalent notation", () => {
  const key = (values: string) => confirmedWindowEvidenceKey("scope", request(`${tool(values)},${compact}`), { "x-compactgate-session": "fixture" });
  expect(key(numbers)).not.toBeNull();
  expect(key(equivalent)).toBe(key(numbers));
  expect(key(numbers.replace("9007199254740993", "9007199254740992"))).not.toBe(key(numbers));
});

it("can still replay a safe-number prefix from the existing sorted hash format", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    const prefix = JSON.parse(`[${tool("[1,0.5]")}]`);
    const sorted = JSON.stringify(prefix, (_key, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
    store.rememberCheckpoint(recoveryHash("session", "opaque-synthetic-numbers"), {
      window: [JSON.parse(compact)], history: prefix, fidelity: "exact", prefixHash: recoveryHash(sorted), prefixHashFormat: "sorted-keys-v1"
    }, 1);
    expect(restoreProviderCheckpoint(store, "session", request(`${tool("[1.0,5e-1]")},${compact}`), 1)?.fidelity).toBe("exact");
  } finally { db.close(); }
});
