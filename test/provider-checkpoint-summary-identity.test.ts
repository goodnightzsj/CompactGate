import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { expect, it } from "vitest";
import { decodeCompactGateCompactionSummary, encodeCompactGateCompactionSummary, encodeCompactGateState } from "../src/server/protocol-conversion.js";
import { rememberProviderCheckpoint, restoreProviderCheckpoint } from "../src/server/provider-state-checkpoints.js";
import { ProviderStateRecoveryStore } from "../src/server/provider-state-recovery-store.js";
import { compileProviderStateAttempt } from "../src/server/provider-state-portability.js";
import { stripCompactionItemIds } from "../src/server/provider-state-portability.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([false, true].flatMap(repeat => [0, 1].flatMap(retentionHours =>
  ["cropped", "full"].map(window => ({ repeat, retentionHours, window })))))
  ("does not revive the first checkpoint: repeat=$repeat retention=$retentionHours window=$window", async ({ repeat, retentionHours, window }) => {
  const seen: Array<Record<string, unknown>> = [];
  let compactCalls = 0;
  const summary = "The account identifier is Acme. Continue the migration task.";
  const initial = { type: "message", role: "user", content: "The target region is eu-west-2; the account is Acme." };
  const recent = { type: "message", role: "user", content: "Correction: the target region is us-east-1. Use this region from now on." };
  const upstream = await startUpstream(async (req, res) => {
    const request = JSON.parse((await captureRequest(req)).body.toString());
    seen.push(request);
    if (req.url === "/v1/messages") {
      compactCalls++;
      writeJsonResponse(res, { id: `msg_compact_${compactCalls}`, type: "message", role: "assistant",
        content: [{ type: "compaction", content: compactCalls === 1 || repeat ? summary : `${summary} New turn.` }], stop_reason: "end_turn" });
    } else {
      const hasCompaction = request.input.some((item: Record<string, unknown>) => item.type === "compaction");
      writeJsonResponse(res, hasCompaction ? { error: { code: "invalid_responses_request" } }
        : { id: "resp_success", status: "completed", output: [] }, hasCompaction ? 400 : 200);
    }
  });
  const app = await startApp(upstream.url, upstream.url, {
    primary: { upstream_protocol: "anthropic_messages" },
    primary_failover: { auto_schedule: false, state_recovery_retention_hours: retentionHours }
  });
  const headers = { "x-compactgate-session": "repeat-summary", "x-codex-beta-features": "remote_compaction_v2" };
  async function compact(input: unknown[]) {
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false,
      input: [...input, { type: "compaction_trigger" }] }, headers);
    const body = await response.json() as { output: Array<Record<string, unknown>> };
    expect(response.status, JSON.stringify(body)).toBe(200);
    await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    return body.output.find(item => item.type === "compaction")!;
  }
  const first = await compact([initial]);
  const second = await compact([first, recent]);
  expect(decodeCompactGateCompactionSummary(second.encrypted_content)).toBe(repeat ? summary : `${summary} New turn.`);
  await app.config.patch({ primary: { upstream_protocol: "openai_responses" } });
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false,
    input: [...(window === "full" ? [first, recent, { type: "compaction_trigger" }] : []),
      second, { type: "message", role: "user", content: "Continue with the corrected region." }] }, headers);
  const text = await response.text();
  expect(response.status, JSON.stringify({ text, seen })).toBe(200);
  const finalInput = JSON.stringify(seen.at(-1)?.input);
  if (window === "full" || retentionHours > 0) expect(finalInput).toContain(recent.content);
  // A readable-summary fallback is allowed; reintroducing a superseded fact is not.
  expect(finalInput).not.toContain(initial.content);
  expect(response.headers.get("x-compactgate-context-fidelity")).not.toBe("exact");
});

it.each((["remote_v1", "remote_v2"] as const).flatMap(mode =>
  [false, true].map(legacy => ({ mode, legacy }))))("keeps $mode branches distinct after reopening, legacy=$legacy", async ({ mode, legacy }) => {
  const databasePath = path.join(await makeConfigDir(), "recovery.sqlite");
  let db = new DatabaseSync(databasePath);
  const summary = "The account is Acme. Continue the migration task.";
  const tail = { type: "message", role: "user", content: "Continue." };
  const histories = ["Original branch.", "Corrected branch."].map(content => [{ type: "message", role: "user", content }]);
  const compactions = histories.map((_, index) => ({ type: "compaction", id: `cmp_${index}`,
    encrypted_content: legacy ? encodeCompactGateState({ kind: "compaction_summary", summary }) : encodeCompactGateCompactionSummary(summary) }));
  try {
    const store = new ProviderStateRecoveryStore(db);
    store.configureRetention(1);
    for (let index = 0; index < histories.length; index++) {
      const result: BufferedUpstreamResult = {
        status: 200, responseBody: Buffer.from(JSON.stringify({ status: "completed", output: [compactions[index]] })),
        responseHeaders: { "content-type": "application/json" }, responseBodyTruncated: false,
        errorSummary: null, firstTokenMs: null, streamSummary: null, clientDisconnectPhase: "none"
      };
      expect(rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration,
        conversationHash: "session", retentionHours: 1, mode, result,
        requestBody: Buffer.from(JSON.stringify({ store: false, input: histories[index] })) })).toBe(true);
    }
    db.close();
    db = new DatabaseSync(databasePath);
    const reopened = new ProviderStateRecoveryStore(db);
    reopened.configureRetention(1);
    for (const index of [1, 0]) {
      const body = stripCompactionItemIds(Buffer.from(JSON.stringify({ store: false, input: [compactions[index], tail] }))).body;
      const compiled = compileProviderStateAttempt(body, {
        strategy: "error_400", errorCode: "invalid_responses_request",
        recoverCompaction: input => restoreProviderCheckpoint(reopened, "session", input, 1)
      });
      expect(compiled.fidelity).toBe(legacy ? "summary" : "exact");
      expect(JSON.parse(compiled.body.toString()).input).toEqual(legacy
        ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: summary }] }, tail]
        : [...histories[index], tail]);
    }
  } finally { db.close(); }
});
