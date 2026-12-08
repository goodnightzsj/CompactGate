import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["input[0]", "input[0].content[0].encrypted_content", "input[0].encrypted_content"])(
  "keeps full-ciphertext field coordinates at the reported level: %s", async param => {
    const original = { model: "synthetic", input: [{ type: "agent_message", content: [
      { type: "encrypted_content", encrypted_content: "gAAAA_synthetic_nested" },
      { type: "input_text", text: "Readable synthetic history." }
    ] }] };
    const error = { error: { type: "invalid_request_error", code: "invalid_encrypted_content", param,
      message: "The encrypted content gAAAA_synthetic_nested could not be verified." } };
    const sent: unknown[] = [];
    const upstream = await startUpstream(async (req, res) => {
      sent.push(JSON.parse((await captureRequest(req)).body));
      writeJsonResponse(res, sent.length === 1 ? error : { status: "completed", output: [] }, sent.length === 1 ? 400 : 200);
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", original);
    await response.text();
    const wrongLevel = param === "input[0].encrypted_content";
    expect(response.status).toBe(wrongLevel ? 400 : 200);
    expect(sent).toHaveLength(wrongLevel ? 1 : 2);
  });

it.each(["reasoning", "compaction", "agent_message"].flatMap(kind => [false, true].map(conflict => ({ kind, conflict }))))(
  "requires consistent full ciphertext and param: $kind conflict=$conflict", async ({ kind, conflict }) => {
    const seals = ["gAAAA_synthetic_full_seal_A", "gAAAA_synthetic_full_seal_B"];
    const original = { model: "synthetic", store: false, input: [
      ...(kind === "agent_message" ? [{ type: kind, content: [...seals.map(encrypted_content => ({ type: "encrypted_content", encrypted_content })),
        { type: "input_text", text: "Readable synthetic agent message." }] }]
        : seals.map((encrypted_content, index) => ({ type: kind, encrypted_content,
          ...(kind === "compaction" ? { id: `cmp_${index}` } : { summary: [] }) }))),
      { type: "message", role: "user", content: "Continue with the recorded result." }
    ] };
    const error = { error: { type: "invalid_request_error", code: "invalid_encrypted_content",
      param: kind === "agent_message" ? `input[0].content[${conflict ? 1 : 0}].encrypted_content` : `input[${conflict ? 1 : 0}].encrypted_content`,
      message: `The encrypted content ${seals[0]} could not be verified.` } };
    const sent: unknown[] = [];
    const upstream = await startUpstream(async (req, res) => {
      sent.push(JSON.parse((await captureRequest(req)).body));
      writeJsonResponse(res, sent.length === 1 ? error : { id: "resp_synthetic", status: "completed", output: [] }, sent.length === 1 ? 400 : 200);
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", original);
    const result = await response.json();
    if (conflict) {
      expect({ status: response.status, sent, result }).toEqual({ status: 400, sent: [original], result: error });
    } else {
      expect(response.status).toBe(200);
      expect(sent).toHaveLength(2);
    }
  }
);

it.each(["matching-id", "conflicting-id", "absent-id", "absent-index", "unrelated-param"])(
  "validates explicit error coordinates before any compaction ID repair: %s", async mode => {
    const original = { model: "synthetic", store: false, input: [
      { type: "compaction", id: "cmp_a", encrypted_content: "gAAAA_synthetic_A" },
      { type: "compaction", id: "cmp_b", encrypted_content: "gAAAA_synthetic_B" },
      { role: "user", content: "Continue." }
    ] };
    const error = { error: { code: "invalid_encrypted_content", type: "invalid_request_error",
      message: mode === "unrelated-param" ? "The encrypted content gAAAA_synthetic_A could not be verified."
        : `The encrypted content for item ${mode === "absent-id" ? "cmp_missing" : "cmp_a"} could not be verified.`,
      param: mode === "absent-id" ? "" : mode === "unrelated-param" ? "input[0].metadata"
        : `input[${mode === "conflicting-id" ? 1 : mode === "absent-index" ? 99 : 0}].encrypted_content`
    } };
    const sent: unknown[] = [];
    const upstream = await startUpstream(async (req, res) => {
      sent.push(JSON.parse((await captureRequest(req)).body));
      writeJsonResponse(res, sent.length === 1 ? error : { status: "completed", output: [] }, sent.length === 1 ? 400 : 200);
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", original);
    await response.text();
    expect(response.status).toBe(mode === "matching-id" ? 200 : 400);
    if (mode === "matching-id") expect(sent).toEqual([original, { ...original, input: [
      { type: "compaction", encrypted_content: "gAAAA_synthetic_A" }, ...original.input.slice(1)
    ] }]);
    else expect(sent).toEqual([original]);
  }
);

it.each([false, true].flatMap(cached => ["matching-id", "id-only", "wrong-id", "wrong-index", "absent-index", "wrong-field"]
  .map(mode => ({ cached, mode }))))(
  "checks the original identity after an ID-only probe: cached=$cached mode=$mode", async ({ cached, mode }) => {
    const state = { type: "compaction", id: "cmp_probe", encrypted_content: "opaque-synthetic-state" };
    const next = { role: "user", content: "What was the deployment region?" };
    const original = { model: "synthetic", store: false, input: [state, next] };
    const firstError = { error: { code: "invalid_encrypted_content", type: "invalid_request_error",
      message: "The encrypted content for item cmp_probe could not be verified.", param: "input[0].encrypted_content" } };
    const secondError = { error: { ...firstError.error,
      message: `The encrypted content for item ${mode === "wrong-id" ? "cmp_other" : "cmp_probe"} could not be verified.`,
      param: mode === "id-only" ? "" : mode === "wrong-field" ? "input[0].metadata"
        : `input[${mode === "wrong-index" ? 1 : mode === "absent-index" ? 99 : 0}].encrypted_content`
    } };
    const sent: typeof original[] = [];
    let priming = cached;
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body) as typeof original;
      sent.push(body);
      const compaction = body.input.find(item => "type" in item && item.type === "compaction");
      const rejection = compaction && "id" in compaction ? firstError : compaction && !priming ? secondError : null;
      writeJsonResponse(res, rejection ?? { status: "completed", output: [] }, rejection ? 400 : 200);
    });
    const app = await startApp(upstream.url);
    const headers = { "x-compactgate-session": "locator-probe", "x-codex-beta-features": "remote_compaction_v2" };
    if (cached) {
      const seed = await postJson(app.url, "/v1/responses", original, headers);
      expect(seed.status).toBe(200);
      await seed.text();
      await waitForLogEntry(app.url, log => log.request_id === seed.headers.get("x-compactgate-request-id"));
      priming = false;
      sent.length = 0;
    }
    const response = await postJson(app.url, "/v1/responses", original, headers);
    const result = await response.json();
    const consistent = mode === "matching-id" || mode === "id-only";
    expect(response.status).toBe(consistent ? 200 : 400);
    const probe = { ...original, input: [{ type: state.type, encrypted_content: state.encrypted_content }, next] };
    expect(sent).toEqual([...(cached ? [] : [original]), probe, ...(consistent ? [{ ...original, input: [next] }] : [])]);
    if (!consistent) expect(result).toEqual(secondError);
  }
);
