import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { classifyProviderStateFailure } from "../src/server/provider-state-errors.js";
import { runProviderStateMigration } from "../src/server/provider-state-migration.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const envelope = (message: string) => ({ error: { type: "invalid_request_error", code: "invalid_request_unclassified", param: "", message } });
const tags = "[trace_id=fixture code=30000]";
const explicit = (suffix: string) => envelope(`The encrypted content gAAA...${suffix} could not be verified. Reason: Encrypted content could not be decrypted or parsed. ${tags}`);
const generic = envelope(`模型服务调用失败 ${tags}`);
const encode = (v: unknown) => Buffer.from(JSON.stringify(v));
const item = (suffix: string, id: string) => ({ type: "compaction", id, encrypted_content: "gAAA_synthetic_" + suffix });
const reasoning = { type: "reasoning", encrypted_content: "gAAA_reasoning_KEEP", summary: [] };
const agent = { type: "agent_message", content: [{ type: "input_text", text: "keep" },
  { type: "encrypted_content", encrypted_content: "gAAA_agent_KEEP" }] };
const body = (input: unknown[]) => ({ model: "fixture", store: false, input: [...input, reasoning, agent,
  { type: "function_call", name: "lookup", call_id: "c", arguments: "{}" },
  { type: "function_call_output", call_id: "c", output: { encrypted_content: "gAAA_business_HgA=" } }] });

describe("provider-state compatibility error family", () => {
  it.each([null, "invalid_encrypted_content"].flatMap(code =>
    ["match", "conflicting param", "wrong seal", "duplicate"].map(mode => ({ code, mode }))))(
    "recovers complete compact JWE only with a unique consistent locator ($code, $mode)", async ({ code, mode }) => {
      const header = Buffer.from('{"alg":"dir","enc":"A256GCM"}').toString("base64url");
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", randomBytes(32), iv);
      cipher.setAAD(Buffer.from(header));
      const encrypted = Buffer.concat([cipher.update("Synthetic compaction fixture"), cipher.final()]);
      const seal = [header, "", iv.toString("base64url"), encrypted.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
      const target = { type: "compaction", id: "cmp_fixture", encrypted_content: seal };
      const original = body([target]);
      if (mode === "duplicate") original.input.push({ ...target, id: "cmp_duplicate" });
      const error = { error: { type: "invalid_request_error", code,
        param: mode === "conflicting param" ? "input[1].encrypted_content" : "input[0].encrypted_content",
        message: `The encrypted content ${mode === "wrong seal" ? seal + "x" : seal} could not be verified.` } };
      const sent: unknown[] = [];
      const upstream = await startUpstream(async (req, res) => {
        sent.push(JSON.parse((await captureRequest(req)).body));
        writeJsonResponse(res, sent.length === 1 ? error : { id: "resp_fixture", status: "completed", output: [] }, sent.length === 1 ? 400 : 200);
      });
      const app = await startApp(upstream.url);
      const response = await postJson(app.url, "/v1/responses", original, { "x-codex-beta-features": "remote_compaction_v2" });
      expect(response.status).toBe(mode === "match" ? 200 : 400);
      if (mode === "match") {
        await response.text();
        expect(sent).toEqual([original, body([{ type: target.type, encrypted_content: seal }])]);
      } else {
        expect(await response.json()).toEqual(error);
        expect(sent).toEqual([original]);
      }
    });

  it.each(["vDcx", "HgA="])("targets only one compaction among mixed carriers (%s)", async suffix => {
    const first = item("other", "keep"), target = item(suffix, "remove");
    const input = body([first, target]);
    const sent: unknown[] = [];
    const upstream = await startUpstream(async (req, res) => {
      sent.push(JSON.parse((await captureRequest(req)).body));
      writeJsonResponse(res, sent.length === 1 ? explicit(suffix) : { output: [] }, sent.length === 1 ? 400 : 200);
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", input, { "x-compactgate-session": "short-hint" });
    expect(response.status).toBe(200);
    await response.text();
    expect(sent).toEqual([input, body([first, { type: "compaction", encrypted_content: target.encrypted_content }])]);
    const log = await waitForLogEntry(app.url, e => e.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.provider_state_portability?.attempts[0]).toMatchObject({ error_family: "provider_state_compatibility",
      error_code: "invalid_encrypted_content" });
  });

  it.each([2, 3, 4])("removes only successively rejected IDs within the send budget (%i targets)", async count => {
    const targets = Array.from({ length: count }, (_, i) => item("seal" + i, "cmp" + i));
    const untouched = item("other", "keep");
    const sent: unknown[] = [];
    const upstream = await startUpstream(async (req, res) => {
      sent.push(JSON.parse((await captureRequest(req)).body));
      const target = targets[sent.length - 1];
      if (target) writeJsonResponse(res, envelope(`The encrypted content for item ${target.id} could not be verified.`), 400);
      else writeJsonResponse(res, { status: "completed", output: [] });
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", body([...targets, untouched]));
    await response.text();
    expect(response.status).toBe(count < 4 ? 200 : 400);
    expect(sent).toEqual(Array.from({ length: Math.min(count + 1, 4) }, (_, attempt) => body([
      ...targets.map((t, i) => i < attempt ? { type: t.type, encrypted_content: t.encrypted_content } : t), untouched
    ])));
  });

  it.each(["cold", "warm", "repeat", "collision", "absent", "nested-collision", "stored", "reference", "conflict", "unrelated-field", "wrong-level"])(
    "preserves history and respects the generic gate: %s", async mode => {
      const compaction = item("HgA=", "cmp");
      const input = body([compaction]);
      if (mode === "collision") input.input.push({ ...compaction, id: "other" });
      if (mode === "nested-collision") input.input.push({ type: "agent_message", content: [
        { type: "encrypted_content", encrypted_content: "gAAA_different_HgA=" }] });
      if (mode === "wrong-level") input.input[0] = { type: "agent_message", content: [
        { type: "input_text", text: "keep" }, { type: "encrypted_content", encrypted_content: compaction.encrypted_content }] };
      if (mode === "stored") input.store = true;
      if (mode === "reference") input.input.push({ type: "item_reference", id: "cmp" });
      const error = mode === "cold" || mode === "warm" ? generic : explicit(mode === "absent" ? "none" : "HgA=");
      if (mode === "conflict") error.error.param = "input[1].encrypted_content";
      if (mode === "unrelated-field") error.error.param = "input[0].metadata";
      if (mode === "wrong-level") error.error.param = "input[0].encrypted_content";
      const raw = encode(error);
      const sent: unknown[] = [];
      const recovery = await runProviderStateMigration({ canonicalBody: encode(input), targetStateDomain: "fixture",
        canReplay: () => true, startGenericRecovery: () => mode === "warm" ? "profile_switch_failure" : null,
        send: async bytes => { sent.push(JSON.parse(bytes.toString())); return {
          status: 400, responseBody: raw, responseHeaders: {}, responseBodyTruncated: false,
          streamSummary: null, errorSummary: "HTTP 400", firstTokenMs: null, clientDisconnectPhase: "none" }; } });
      const expected = mode === "warm" || mode === "repeat" ? [input, body([{ type: "compaction", encrypted_content: compaction.encrypted_content }])] : [input];
      expect(sent).toEqual(expected);
      expect(recovery.result.responseBody).toEqual(raw);
      if (sent.length > 1) expect(recovery.policy).toBeUndefined();
    });

  it("groups the generic response without presenting it as confirmed decryption failure", async () => {
    const upstream = await startUpstream(async (_req, res) => writeJsonResponse(res, generic, 400));
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", body([item("HgA=", "cmp")]));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(generic);
    const log = await waitForLogEntry(app.url, e => e.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.provider_state_portability?.attempts).toMatchObject([{ error_family: "provider_state_compatibility", error_evidence: "candidate", error_code: null }]);
  });
  it.each(["masked", "generic", "exact", "cached"].flatMap(mode => ["absent", "covering", "expires", ...(["masked", "exact"].includes(mode) ? ["older-only"] : [])]
    .map(checkpoint => ({ mode, checkpoint }))))("loses the locator after a $mode probe: $checkpoint checkpoint", async ({ mode, checkpoint }) => {
    const target = item("HgA=", "cmp");
    const prefix = checkpoint === "older-only" ? [item("OLD1", "older")] : [];
    const original = body([...prefix, target]);
    const history = { type: "message", role: "user", content: "Recorded earlier history." };
    const restored = body(checkpoint === "older-only" ? [history, target] : [history]);
    const last = encode(envelope("The encrypted content could not be verified."));
    const later = encode({ error: { code: "invalid_encrypted_content", param: "input[1].encrypted_content" } });
    const first = mode === "exact" ? { error: { code: "invalid_encrypted_content", param: `input[${prefix.length}].encrypted_content` } }
      : mode === "generic" ? generic : explicit("HgA=");
    const covers = checkpoint === "covering" || checkpoint === "expires";
    const sent: unknown[] = [];
    const cached = mode === "cached";
    const restoredAttempt = cached ? 2 : 3;
    const recovery = await runProviderStateMigration({ canonicalBody: encode(original), targetStateDomain: "fixture",
      canReplay: () => true, startGenericRecovery: () => "profile_switch_failure",
      cachedPolicy: cached ? { base: "original", failure: null, stripCompactionIds: true, priorEncryptedFailures: [], rejectedCompaction: false, unavailable: false } : null,
      recoverCompaction: () => checkpoint === "absent" || checkpoint === "expires" && sent.length >= restoredAttempt
        ? null : { body: encode(restored), fidelity: "exact" },
      send: async bytes => { sent.push(JSON.parse(bytes.toString())); return { status: sent.length === restoredAttempt && checkpoint !== "expires" ? 200 : 400,
        responseBody: sent.length === 1 && !cached ? encode(first)
          : sent.length === restoredAttempt - 1 ? last : checkpoint === "expires" ? later : encode({ output: [] }),
        responseHeaders: {}, responseBodyTruncated: false, streamSummary: null, firstTokenMs: null,
        errorSummary: null, clientDisconnectPhase: "none" }; } });
    expect(sent).toEqual([...(cached ? [] : [original]), body([...prefix, { type: target.type, encrypted_content: target.encrypted_content }]),
      ...(covers ? [restored] : [])]);
    if (covers) expect(recovery.attempts.at(-1)?.compiled.fidelity).toBe("exact");
    if (checkpoint !== "covering") expect(recovery.result.responseBody).toEqual(checkpoint === "expires" ? later : last);
    expect(recovery.policy).toBeUndefined();
  });
  it.each(["http", "sse"])("uses real target-health and repeat evidence for the generic %s envelope", async transport => {
    const original = body([item("HgA=", "cmp")]), sent: unknown[] = [];
    const wire = `data: ${JSON.stringify({ type: "error", error: generic.error })}\n\n`;
    const upstream = await startUpstream(async (req, res) => {
      const payload = JSON.parse((await captureRequest(req)).body);
      if (!Array.isArray(payload.input)) { writeJsonResponse(res, { id: "resp_seed", status: "completed", output: [] }); return; }
      sent.push(payload);
      if (payload.input[0].id && transport === "http") { writeJsonResponse(res, generic, 400); return; }
      if (transport === "sse") { res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(payload.input[0].id ? wire : 'data: {"type":"response.completed","response":{"id":"resp_ok","status":"completed","output":[]}}\n\n'); }
      else writeJsonResponse(res, { id: "resp_ok", status: "completed", output: [] });
    });
    const app = await startApp(upstream.url);
    const seed = await postJson(app.url, "/v1/responses", { model: "fixture", input: "seed" }, { "x-compactgate-session": "seed" });
    await seed.text();
    await waitForLogEntry(app.url, e => e.request_id === seed.headers.get("x-compactgate-request-id"));
    const stream = transport === "sse", headers = { "x-compactgate-session": "unknown-session" };
    const payload = { ...original, stream };
    const first = await postJson(app.url, "/v1/responses", payload, headers);
    if (stream) expect(await first.text()).toBe(wire);
    else { expect(first.status).toBe(400); expect(await first.json()).toEqual(generic); }
    const second = await postJson(app.url, "/v1/responses", payload, headers);
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("resp_ok");
    const idOnly = { ...body([{ type: "compaction", encrypted_content: "gAAA_synthetic_HgA=" }]), stream };
    expect(sent).toEqual([payload, payload, idOnly]);
    const log = await waitForLogEntry(app.url, e => e.request_id === second.headers.get("x-compactgate-request-id"));
    expect(log.provider_state_portability).toMatchObject({ trigger: "legacy_failure_threshold", attempts: [
      { error_evidence: "candidate" }, { fidelity: "exact" }] });
  });
  it.each(["explicit", "eligible generic", "ID-free eligible generic"])("uses a complete checkpoint without discarding other seals (%s)", async mode => {
    const idFree = body([{ type: "compaction", encrypted_content: "gAAA_synthetic_HgA=" }]);
    const original = mode.startsWith("ID-free") ? idFree : body([item("HgA=", "cmp")]);
    const restored = body([{ type: "message", role: "user", content: "recorded history" }]);
    const expected = original === idFree ? [idFree, restored] : [original, idFree, restored];
    const rejection = mode === "explicit" ? explicit("HgA=") : generic;
    const sent: unknown[] = [];
    let gates = 0;
    const recovery = await runProviderStateMigration({ canonicalBody: encode(original), canReplay: () => true, targetStateDomain: "test",
      startGenericRecovery: () => { gates++; return "legacy_failure_threshold"; }, recoverCompaction: () => ({ body: encode(restored), fidelity: "exact" }),
      send: async bytes => { sent.push(JSON.parse(bytes.toString())); return { status: sent.length < expected.length ? 400 : 200,
        responseBody: encode(sent.length < expected.length ? rejection : { output: [] }), responseHeaders: {},
        responseBodyTruncated: false, streamSummary: null, firstTokenMs: null, errorSummary: null, clientDisconnectPhase: "none" }; } });
    expect(sent).toEqual(expected);
    expect(gates).toBe(mode === "explicit" ? 0 : 1);
    expect(recovery.result.status).toBe(200);
    expect(recovery.policy).toBeUndefined();
  });
  it.each(["trace_id=a trace-id=b", "a=1 b=", "a=1 trailing words", "a=[x] b=2"])("rejects malformed group %s", group => {
    const e = explicit("HgA=");
    e.error.message = e.error.message.replace(tags, `[${group}]`);
    expect(classifyProviderStateFailure(400, encode(e))).toBeNull();
  });
});
