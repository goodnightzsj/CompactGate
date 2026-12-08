import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { expect, it } from "vitest";
import { parseProtocolRecord } from "../src/server/protocol-json.js";
import { ProviderStateRecoveryStore } from "../src/server/provider-state-recovery-store.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const scenarios = [
  { name: "schema-safe", literal: "9007199254740991", schema: true, stringArguments: false },
  { name: "schema-unsafe", literal: "9007199254740993", schema: true, stringArguments: false },
  { name: "object-arguments-unsafe", literal: "9007199254740993", schema: false, stringArguments: false },
  { name: "string-arguments-control", literal: "9007199254740993", schema: false, stringArguments: true }
];

it.each((["openai_responses", "anthropic_messages"] as const).flatMap(protocol =>
  scenarios.map(scenario => ({ protocol, ...scenario }))))(
  "new checkpoint preserves $name through $protocol", async ({ protocol, literal, schema, stringArguments }) => {
    const sent: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const raw = (await captureBody(req)).toString();
      sent.push(raw);
      const parsed = JSON.parse(raw);
      if (protocol === "openai_responses" && parsed.previous_response_id) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", code: "previous_response_not_found" } }, 400);
        return;
      }
      const id = sent.length === 1 ? "synthetic_seed" : "synthetic_follow";
      writeJsonResponse(res, protocol === "openai_responses"
        ? { id, status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Recorded." }] }] }
        : { id, type: "message", role: "assistant", content: [{ type: "text", text: "Recorded." }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } });
    });
    const app = await startApp(upstream.url, upstream.url, {
      primary: { upstream_protocol: protocol },
      primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 }
    });
    const headers = { "content-type": "application/json", "x-compactgate-session": "synthetic-new-checkpoint" };
    const value = `{"record":${literal}}`;
    const argumentsWire = schema ? '"{}"' : stringArguments ? JSON.stringify(value) : value;
    const parameters = schema ? `{"type":"object","properties":{"record":{"type":"integer","enum":[${literal}]}}}` : '{"type":"object"}';
    const input = `[{"type":"additional_tools","tools":[{"type":"function","name":"lookup","parameters":${parameters}}]},` +
      '{"type":"message","role":"user","content":"Look up the synthetic record."},' +
      `{"type":"function_call","name":"lookup","call_id":"call_synthetic","arguments":${argumentsWire}},` +
      '{"type":"function_call_output","call_id":"call_synthetic","output":"Synthetic result."},' +
      '{"type":"message","role":"user","content":"Remember this exact tool exchange."}]';
    const seed = await fetch(app.url + "/v1/responses", { method: "POST", headers,
      body: `{"model":"synthetic","store":false,"input":${input}}` });
    const seedBody = await seed.json();
    expect(seed.status, JSON.stringify(seedBody)).toBe(200);
    expect(typeof seedBody.id).toBe("string");
    await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(literal);

    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"), { readOnly: true });
    let snapshot: string;
    try {
      const rows = db.prepare("SELECT snapshot FROM provider_state_checkpoints").all();
      expect(rows).toHaveLength(1);
      snapshot = String(rows[0].snapshot);
    } finally { db.close(); }

    const follow = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false,
      previous_response_id: seedBody.id, input: "Replay the recorded history exactly." }, headers);
    const followText = await follow.text();
    expect(follow.status, followText).toBe(200);
    await waitForLogEntry(app.url, row => row.request_id === follow.headers.get("x-compactgate-request-id"));
    expect(follow.headers.get("x-compactgate-context-fidelity")).toBe("exact");
    expect(sent).toHaveLength(protocol === "openai_responses" ? 3 : 2);
    expect(sent.at(-1)).toContain("Remember this exact tool exchange.");
    expect(sent.at(-1)).not.toContain("previous_response_id");
    expect.soft(snapshot).toContain(literal);
    expect(sent.at(-1)).toContain(literal);
  }
);

it.each(["9007199254740991", "9007199254740993"])("public checkpoint store preserves exact new snapshot %s on read", literal => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    store.configureRetention(1);
    const source = parseProtocolRecord(Buffer.from(`{"input":[{"type":"additional_tools","tools":[` +
      `{"type":"function","name":"lookup","parameters":{"enum":[${literal}]}}]}]}`))!;
    const history = source.input as unknown[];
    expect(JSON.stringify(history)).toContain(literal);
    expect(store.rememberCheckpoint("synthetic-exact", { window: [], history, prefixHash: null, fidelity: "exact" }, 1)).toBe(true);
    const snapshot = String(db.prepare("SELECT snapshot FROM provider_state_checkpoints").get()!.snapshot);
    expect(snapshot).toContain(literal);
    const readBack = new ProviderStateRecoveryStore(db).findCheckpoint("synthetic-exact", 1);
    expect(readBack?.fidelity).toBe("exact");
    const restored = JSON.stringify(readBack);
    expect(restored).toContain(literal);
  } finally { db.close(); }
});
