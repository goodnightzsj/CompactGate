import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { restoreProviderCheckpoint } from "../src/server/provider-state-checkpoints.js";
import { ProviderStateRecoveryStore, recoveryHash } from "../src/server/provider-state-recovery-store.js";
import { compileProviderStateAttempt, stripCompactionItemIds } from "../src/server/provider-state-portability.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

for (const literal of ["9007199254740991", "9007199254740993"]) {
  it.each(["passthrough", "state-error", "checkpoint", "bridge"])(
    `preserves the unrelated tool schema through %s (${literal})`, async mode => {
      const sent: string[] = [];
      const upstream = await startUpstream(async (req, res) => {
        const raw = (await captureBody(req)).toString();
        const body = JSON.parse(raw);
        if (body.metadata?.stage !== "seed") sent.push(raw);
        if (mode === "state-error" && body.input.some((item: { type?: string }) => item.type === "reasoning")) {
          return writeJsonResponse(res, { error: { code: "invalid_encrypted_content", param: "input[0].encrypted_content" } }, 400);
        }
        if (mode === "checkpoint" && body.previous_response_id) {
          return writeJsonResponse(res, { error: { code: "previous_response_not_found" } }, 400);
        }
        writeJsonResponse(res, { id: body.metadata?.stage === "seed" ? "resp_seed" : "resp_follow", status: "completed", output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic answer." }] }
        ] });
      });
      const app = await startApp(upstream.url, upstream.url, { primary_failover: {
        auto_schedule: false, state_recovery_retention_hours: mode === "checkpoint" ? 1 : 0
      }, compact: { upstream_mode: "split" } });
      const headers = { "content-type": "application/json", "x-compactgate-session": "synthetic-number-recovery" };
      if (mode === "checkpoint") {
        const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false,
          input: [{ type: "message", role: "user", content: "Remember this synthetic history." }], metadata: { stage: "seed" } }, headers);
        expect(seed.status).toBe(200);
        await seed.text();
        await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
      }
      const firstItem = mode === "state-error"
        ? '{"type":"reasoning","encrypted_content":"synthetic-rejected-seal","summary":[]},'
        : mode === "bridge" ? '{"type":"compaction","encrypted_content":"This is a readable synthetic summary of the earlier conversation."},' : "";
      const previous = mode === "checkpoint" ? ',"previous_response_id":"resp_seed"' : "";
      const raw = `{"model":"synthetic","store":false${previous},"input":[${firstItem}{"type":"message","role":"user","content":"Look up the constrained record."}],"tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{"id":{"type":"integer","enum":[${literal}]}}}}]}`;
      const response = await fetch(app.url + "/v1/responses", { method: "POST", headers, body: raw });
      await response.text();
      expect(response.status).toBe(200);
      const final = sent.at(-1)!;
      const finalInput = JSON.parse(final).input;
      if (mode === "state-error") {
        expect(sent).toHaveLength(2);
        expect(finalInput.some((item: { type?: string }) => item.type === "reasoning")).toBe(false);
      } else if (mode === "checkpoint") {
        expect(sent).toHaveLength(2);
        expect(final).not.toContain("previous_response_id");
        expect(final).toContain("Remember this synthetic history.");
        expect(response.headers.get("x-compactgate-context-fidelity")).toBe("exact");
      } else {
        expect(sent).toHaveLength(1);
        if (mode === "bridge") expect(finalInput[0]).toMatchObject({ role: "assistant", type: "message" });
      }
      if (mode !== "bridge") expect(sent[0]).toContain(`"enum":[${literal}]`);
      process.stdout.write(JSON.stringify({ mode, literal, attempts: sent.length,
        first: /"enum":\[([^\]]+)\]/.exec(sent[0])?.[1], last: /"enum":\[([^\]]+)\]/.exec(final)?.[1],
        fidelity: response.headers.get("x-compactgate-context-fidelity") }) + "\n");
      expect(final).toContain(`"enum":[${literal}]`);
    }
  );
}

it.each(["continuation", "compaction"])("preserves current constraints and tool tail after %s window validation", mode => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    const seal = { type: "compaction", encrypted_content: "opaque-synthetic-number-window" };
    const history = [{ type: "message", role: "user", content: "Complete saved history." }];
    const window = mode === "compaction" ? [seal] : [];
    expect(store.rememberCheckpoint(mode === "compaction" ? recoveryHash("session", seal.encrypted_content)
      : recoveryHash("session", "response", "resp_saved"), { history, window, prefixHash: null, fidelity: "exact" }, 1)).toBe(true);
    const payload = '{"index":9007199254740993,"nested":[0.1234567890123456789,1e400,1e-400,-0]}';
    const tail = `{"type":"function_call","name":"lookup","call_id":"call","arguments":${payload}}`;
    const request = Buffer.from(`{"model":"fixture","store":false,${mode === "continuation" ? '"previous_response_id":"resp_saved",' : ""}"input":[${mode === "compaction" ? JSON.stringify(seal) + "," : ""}${tail}],"tools":[{"type":"function","name":"lookup","parameters":{"enum":[9007199254740993]}}]}`);
    const restored = restoreProviderCheckpoint(store, "session", request, 1);
    expect(restored?.fidelity).toBe("exact");
    const wire = restored!.body.toString();
    expect(wire).toContain('"enum":[9007199254740993]');
    expect(wire).toContain(payload);
    expect(JSON.parse(wire).input[0]).toEqual(history[0]);
    expect(wire).not.toContain("previous_response_id");
    expect(wire).not.toContain(seal.encrypted_content);
  } finally { db.close(); }
});

it("keeps numeric constraints through compaction ID-only repair and subsequent state cleanup", () => {
  const source = Buffer.from('{"model":"fixture","store":false,"input":[{"type":"compaction","id":"cmp","encrypted_content":"This is a readable synthetic summary of the earlier conversation."}],"tools":[{"type":"function","name":"lookup","parameters":{"enum":[9007199254740993]}}]}');
  const stripped = stripCompactionItemIds(source);
  expect(stripped.removedIds).toBe(1);
  expect(stripped.body.toString()).toContain('"enum":[9007199254740993]');
  const recovered = compileProviderStateAttempt(stripped.body, { strategy: "cross_domain" });
  expect(recovered.fidelity).toBe("summary");
  expect(recovered.body.toString()).toContain('"enum":[9007199254740993]');
});
