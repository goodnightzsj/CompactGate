import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { runProviderStateMigration } from "../src/server/provider-state-migration.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const user = { role: "user", content: "The notebook is blue." };
const cmp = { type: "compaction", id: "cmp_fixture", encrypted_content: "gAAA_confirmed_fixture_LAST" };
const reasoning = { type: "reasoning", encrypted_content: "other_fixture", summary: [] };
const assistant = { role: "assistant", content: "I will remember the notebook." };
const input = [user, cmp, reasoning, assistant];
const next = { role: "user", content: "What colour is the notebook?" };
const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Blue." }] };
const explicit = { error: { type: "invalid_request_error", code: "invalid_request_unclassified", message: "The encrypted content gAAA...LAST could not be verified." } };
const generic = { error: { type: "invalid_request_error", code: "invalid_request_unclassified", param: "", message: "模型服务调用失败 [trace_id=fixture code=30000]" } };

it.each(["http", "key-order", "early-sse", "remote-v2", "remote-text", "latest-fails", "session", "cache-key-only", "prefix", "seal", "model", "expired",
  "profile", "credential", "pending-tool", "pending-result", "reference", "multiple", "only-rejected", "empty-success", "late-sse", "unrelated-400", "auth"])(
  "considers the last confirmed window only after the new original fails: %s", async mode => {
    const accepts = ["http", "key-order", "early-sse", "remote-v2", "remote-text", "latest-fails"].includes(mode);
    let seed = true;
    const sent: Record<string, unknown>[][] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      sent.push(body.input);
      if (body.input.some((x: { type?: string }) => x.type === "compaction")) {
        if (!seed && (mode === "early-sse" || mode === "late-sse")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (mode === "late-sse") res.write('data: {"type":"response.output_text.delta","delta":"already visible"}\n\n');
          res.end(`data: ${JSON.stringify({ type: "error", error: generic.error })}\n\n`);
        } else writeJsonResponse(res, seed ? explicit : mode === "auth" ? { error: { code: "invalid_api_key" } }
          : mode === "unrelated-400" ? { error: { ...generic.error, message: "unsupported parameter" } } : generic, mode === "auth" && !seed ? 401 : 400);
      } else if (seed && mode === "only-rejected" || !seed && mode === "latest-fails") {
        writeJsonResponse(res, { error: { message: "final upstream rejection" } }, 403);
      } else {
        const output = mode === "remote-v2" || seed && mode === "remote-text" ? [{ type: "compaction", encrypted_content: "new_fixture" }] : [message];
        writeJsonResponse(res, { status: "completed", output: seed && mode === "empty-success" ? [] : output });
      }
    });
    const profileCase = mode === "profile" || mode === "credential";
    const app = await startApp(upstream.url, upstream.url, profileCase ? {
      profile_scopes: { codex: { active_profile_id: "a", profiles: ["a", "b"].map(id => ({ id, name: id, config: {
        primary: { ...DEFAULT_CONFIG.primary, base_url: upstream.url, state_domain_id: "shared", api_key: "fixture-key" },
        compact: { ...DEFAULT_CONFIG.compact }
      } })) } }
    } : {});
    const session: Record<string, string> = mode === "cache-key-only" ? {} : { "x-compactgate-session": "fixture-thread" };
    if (profileCase) session["x-compactgate-profile"] = "a";
    const trigger = mode.startsWith("remote-") ? [{ type: "compaction_trigger" }] : [];
    const base = { store: false, model: "fixture-model", prompt_cache_key: "shared-cache" };
    const first = await postJson(app.url, "/v1/responses", { ...base, input: [...input, ...trigger] }, session);
    await first.text();
    expect(first.status).toBe(mode === "only-rejected" ? 403 : 200);
    await waitForLogEntry(app.url, l => l.request_id === first.headers.get("x-compactgate-request-id"));
    expect(sent.length).toBe(3);
    seed = false;
    sent.length = 0;
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const proof = () => db.prepare("SELECT * FROM provider_state_recovery_evidence WHERE evidence_kind='confirmed_window'").all();
      const before = proof();
      if (["cache-key-only", "only-rejected", "empty-success"].includes(mode)) expect(before).toEqual([]);
      else {
        expect(before).toHaveLength(1);
        expect(Number(before[0].expires_at) - Number(before[0].observed_at)).toBe(120_000);
        expect(before[0].evidence_key).toMatch(/^[a-f0-9]{64}$/);
      }
      if (mode === "expired") db.prepare("UPDATE provider_state_recovery_evidence SET expires_at=0 WHERE evidence_kind='confirmed_window'").run();
      if (mode === "profile") session["x-compactgate-profile"] = "b";
      if (mode === "credential") await app.config.updateProfile("codex", "a", undefined, { primary: { api_key: "fixture-rotated" } });
      const tail: unknown[] = [next];
      if (mode === "pending-tool") tail.push({ type: "function_call", name: "write", call_id: "unfinished", arguments: "{}" });
      if (mode === "pending-result") tail.push({ type: "function_call", name: "write", call_id: "job", arguments: "{}" },
        { type: "function_call_output", call_id: "job", output: "working", status: "in_progress" });
      if (mode === "multiple") tail.push({ ...cmp, id: "different" });
      const firstMessage = mode === "key-order" ? { content: user.content, role: user.role } : user;
      const history = [mode === "prefix" ? { ...user, content: "Different notebook." } : firstMessage,
        mode === "seal" ? { ...cmp, encrypted_content: "new_opaque" } : cmp, reasoning, assistant, ...tail, ...trigger];
      const response = await postJson(app.url, "/v1/responses", { ...base, model: mode === "model" ? "other" : base.model,
        ...(mode === "reference" ? { previous_response_id: "resp_external" } : {}), input: history },
      mode === "session" ? { "x-compactgate-session": "different-thread" } : session);
      const text = await response.text();
      expect(sent[0]).toEqual(history);
      expect(sent).toHaveLength(accepts ? 2 : 1);
      if (accepts) {
        expect(sent[1]).toEqual([user, assistant, next, ...trigger]);
        expect(response.status).toBe(mode === "latest-fails" ? 403 : mode === "remote-text" ? 502 : 200);
        expect(text).toContain(mode === "latest-fails" ? "final upstream rejection" : mode === "remote-text" ? "upstream_compaction_missing" : mode === "remote-v2" ? "new_fixture" : "Blue.");
        const log = await waitForLogEntry(app.url, l => l.request_id === response.headers.get("x-compactgate-request-id"));
        expect(log.provider_state_portability?.trigger).toBe("confirmed_window_retry");
        expect(log.provider_state_portability?.attempts[0].error_evidence).toBe("candidate");
        expect(proof()).toEqual(before);
      } else {
        expect(response.status).toBe(mode === "auth" ? 401 : mode === "late-sse" ? 200 : 400);
        if (mode === "late-sse") expect(text).toContain("already visible");
      }
    } finally { db.close(); }
  });

it.each(["complete", "pending", "cancelled"])("prefers a complete checkpoint without extending the retry budget: %s", async mode => {
  const pending = mode === "pending" ? [{ type: "function_call", name: "write", call_id: "job", arguments: "{}" }] : [];
  const encode = (items: unknown[]) => Buffer.from(JSON.stringify({ store: false, input: items }));
  const canonical = encode([...input, next, ...pending]);
  const restored = encode([user, { role: "assistant", content: "Recovered from the checkpoint." }, next, ...pending]);
  const sent: Buffer[] = [];
  let cancelled = false;
  const recovery = await runProviderStateMigration({ canonicalBody: canonical, targetStateDomain: "fixture",
    cachedPolicy: { base: "original", failure: null, stripCompactionIds: true, priorEncryptedFailures: [], rejectedCompaction: false, unavailable: false },
    hasConfirmedWindow: () => true, canReplay: () => !cancelled, startGenericRecovery: () => null,
    recoverCompaction: () => { cancelled = mode === "cancelled"; return { body: restored, fidelity: "exact" }; },
    send: async bytes => {
      sent.push(bytes);
      return { status: 400, responseHeaders: {}, responseBody: Buffer.from(JSON.stringify(sent.length === 1 ? generic : explicit)),
        responseBodyTruncated: false, firstTokenMs: null, errorSummary: "fixture rejection", streamSummary: null, clientDisconnectPhase: "none" };
    }
  });
  expect(sent).toEqual(mode === "complete" ? [canonical, restored] : [canonical]);
  if (mode === "complete") expect(recovery.attempts[1].compiled.fidelity).toBe("exact");
  expect(recovery.policy).toBeUndefined();
});
