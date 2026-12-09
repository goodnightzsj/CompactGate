import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { completedResponseOutput, confirmedWindowEvidenceKey, recoveryPlanKey, restoreProviderCheckpoint } from "../src/server/provider-state-checkpoints.js";
import { classifyProviderStateFailure } from "../src/server/provider-state-errors.js";
import { runProviderStateMigration } from "../src/server/provider-state-migration.js";
import { ProviderStateRecoveryStore, recoveryHash } from "../src/server/provider-state-recovery-store.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { readSearchResponse } from "../src/server/web-search-wire.js";
import { captureBody, JSON_HEADERS, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

const nested = '{"x":'.repeat(12_000) + '"synthetic"' + '}'.repeat(12_000);
const tail = '{"type":"function_call_output","call_id":"synthetic","output":' + nested + '}';
const states = {
  reasoning: { type: "reasoning", summary: [{ type: "summary_text", text: "retained" }], encrypted_content: "synthetic_seal" },
  compaction: { type: "compaction", id: "cmp_synthetic", encrypted_content: "synthetic_compaction" }
};
const error = { error: { type: "invalid_request_error", code: "invalid_encrypted_content",
  param: "input[0].encrypted_content", message: "synthetic rejected seal", trace_id: "synthetic_trace" } };
const rejected: BufferedUpstreamResult = {
  status: 400, responseBody: Buffer.from(JSON.stringify(error)), responseHeaders: JSON_HEADERS,
  responseBodyTruncated: false, firstTokenMs: null, streamSummary: null,
  errorSummary: "synthetic rejected seal", clientDisconnectPhase: "none"
};
const success = { ...rejected, status: 200, errorSummary: null, responseBody: Buffer.from('{"status":"completed","output":[]}') };
const failure = classifyProviderStateFailure(400, rejected.responseBody)!;

describe("provider recovery with deep native JSON", () => {
  it.each([200, 400])("preserves the original request and HTTP %i when a state fingerprint is unavailable", async status => {
    const body = Buffer.from('{"model":"synthetic","store":false,"input":[' +
      tail.replace('"output":', '"encrypted_content":"synthetic_seal","output":') + ']}');
    const sent: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      sent.push(await captureBody(req));
      writeJsonResponse(res, status === 200 ? { status: "completed", output: [] } : error, status);
    });
    const app = await startApp(upstream.url);
    const response = await fetch(`${app.url}/v1/responses`, {
      method: "POST", headers: { ...JSON_HEADERS, "x-compactgate-session": "synthetic-depth" }, body
    });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(status === 200 ? { status: "completed", output: [] } : error);
    expect(sent).toHaveLength(1);
    expect(sent[0] === body.toString()).toBe(true);
    expect(recoveryPlanKey("synthetic", body)).toBeNull();
  });

  it.each(Object.keys(states).flatMap(kind => ["success", "fresh400", "cached"].map(mode => ({ kind, mode }))))(
    "$kind / $mode preserves the original when repair cannot be serialized", async ({ kind, mode }) => {
      const canonicalBody = Buffer.from('{"model":"synthetic","store":false,"input":[' +
        JSON.stringify(states[kind as keyof typeof states]) + ',' + tail + ']}');
      const sent: Buffer[] = [];
      const recovery = await runProviderStateMigration({
        canonicalBody, targetStateDomain: "synthetic", canReplay: () => true, startGenericRecovery: () => null,
        cachedPolicy: mode === "cached" ? { base: "original", failure: kind === "reasoning" ? failure : null,
          stripCompactionIds: kind === "compaction", priorEncryptedFailures: [], rejectedCompaction: false, unavailable: false } : null,
        send: async body => { sent.push(body); return mode === "fresh400" ? rejected : success; }
      });
      expect(sent).toEqual([canonicalBody]);
      expect(recovery.body).toBe(canonicalBody);
      expect(recovery.result).toBe(mode === "fresh400" ? rejected : success);
      expect(recovery.unavailable).toBe(mode === "fresh400" ? true : undefined);
    }
  );

  it.each([new Error("synthetic store failure"), new RangeError("synthetic external range failure")])(
    "does not suppress checkpoint I/O errors: %s", async error => {
      await expect(runProviderStateMigration({
        canonicalBody: Buffer.from(JSON.stringify({ input: [states.compaction] })), targetStateDomain: "synthetic",
        canReplay: () => true, startGenericRecovery: () => null, send: async () => rejected,
        recoverCompaction: () => { throw error; }
      })).rejects.toBe(error);
    }
  );

  it("preserves a rejection whose item cannot be fingerprinted", async () => {
    const canonicalBody = Buffer.from('{"input":[{"type":"reasoning","encrypted_content":null,"summary":' + nested + '}]}');
    const recovery = await runProviderStateMigration({ canonicalBody, targetStateDomain: "synthetic",
      canReplay: () => true, startGenericRecovery: () => null, send: async () => rejected });
    expect(recovery.result).toBe(rejected);
    expect(recovery.attempts).toHaveLength(1);
    expect(recovery.unavailable).toBe(true);
  });

  it.each(["continuation", "compaction", "prefix"])("preserves rejection when the %s checkpoint cannot be rebuilt", async kind => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ProviderStateRecoveryStore(db);
      const state = { type: "compaction", encrypted_content: "synthetic_compaction" };
      const canonicalBody = Buffer.from('{"store":false,' + (kind === "continuation" ? '"previous_response_id":"resp_synthetic",' : '') +
        '"input":[' + (kind === "compaction" ? JSON.stringify(state) + ',' + tail :
          kind === "prefix" ? tail + ',' + JSON.stringify(state) : tail) + ']}');
      const key = kind === "continuation" ? recoveryHash("synthetic", "response", "resp_synthetic") : recoveryHash("synthetic", state.encrypted_content);
      expect(store.rememberCheckpoint(key, { window: [state], history: [{ role: "user", content: "retained" }],
        fidelity: "exact", prefixHash: kind === "prefix" ? "a".repeat(64) : null }, 1)).toBe(true);
      const result = { ...rejected, responseBody: Buffer.from(JSON.stringify({ error: {
        code: kind === "continuation" ? "previous_response_not_found" : "invalid_responses_request"
      } })) };
      const recovery = await runProviderStateMigration({ canonicalBody, targetStateDomain: "synthetic",
        canReplay: () => true, startGenericRecovery: () => null, send: async () => result,
        recoverCompaction: body => restoreProviderCheckpoint(store, "synthetic", body, 1) });
      expect(recovery.result).toBe(result);
      expect(recovery.attempts).toHaveLength(1);
      expect(recovery.unavailable).toBe(true);
      if (kind === "prefix") expect(confirmedWindowEvidenceKey("synthetic", canonicalBody, {
        "x-compactgate-session": "synthetic"
      })).toBeNull();
    } finally { db.close(); }
  });

  it("treats uncomparable deep output as incomplete response evidence", async () => {
    const item = '{"type":"message","role":"assistant","content":[{"type":"output_text","text":"synthetic"}],"metadata":' + nested + '}';
    const responseBody = Buffer.from('data: {"type":"response.output_item.done","output_index":0,"item":' + item + '}\n\n' +
      'data: {"type":"response.completed","response":{"status":"completed","output":[' + item + ']}}\n\n');
    const responseHeaders = { "content-type": "text/event-stream" };
    const observer = createOpenAiStreamObserver(responseHeaders, { maxEventBytes: 128 * 1024 })!;
    observer.observe(responseBody);
    const result = { ...success, responseBody, responseHeaders, streamSummary: await observer.finish() };
    expect(result.streamSummary?.sawCompletedEvent).toBe(true);
    expect(completedResponseOutput(result)).toBeNull();
    expect(() => readSearchResponse(result, "openai_responses")).toThrow("consistent completed Responses output");
  });
});
