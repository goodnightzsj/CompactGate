import { expect, it } from "vitest";
import { classifyProviderStateFailure } from "../src/server/provider-state-errors.js";
import { isEligibleGenericProviderStateFailure } from "../src/server/provider-state-evidence.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([
  { message: "Invalid API key", expected: false },
  { message: "Authentication failed", expected: false },
  { message: "Insufficient balance", expected: false },
  { message: "Too many requests", expected: false },
  { message: "Method not allowed", expected: false },
  { message: "Request failed", code: "authentication_error", expected: false },
  { message: "Request failed", code: "insufficient_quota", expected: false },
  { message: "Request failed", code: "rate_limit_exceeded", expected: false },
  { message: "Request failed", code: "model_not_found", expected: false },
  { message: "Upstream request failed", expected: true }
])("uses error semantics for $message/$code", ({ message, code, expected }) => {
  const body = { error: { message, code }, metadata: { authentication: "ok", billing: "ok", echoed_input: "invalid api key" } };
  expect(isEligibleGenericProviderStateFailure({ status: 502, responseBody: Buffer.from(JSON.stringify(body)),
    responseHeaders: {}, responseBodyTruncated: false, errorSummary: message, streamSummary: null,
    firstTokenMs: null, clientDisconnectPhase: "none" })).toBe(expected);
});

it.each(["trace_id=fixture", "authentication=ok", "billing=ok"])(
  "diagnostic labels do not replace the classified generic failure: %s", async label => {
    const error = { error: { type: "invalid_request_error", code: "invalid_request_unclassified", param: "",
      message: `模型服务调用失败 [${label}]` } };
    const bytes = Buffer.from(JSON.stringify(error));
    expect(classifyProviderStateFailure(400, bytes)?.kind).toBe("unclassified_request");
    const seen: Array<Record<string, unknown>> = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req)) as Record<string, unknown>;
      seen.push(body);
      const reject = Array.isArray(body.input) && body.input.some(item => item.type === "compaction" && item.id);
      writeJsonResponse(res, reject ? error : { id: `resp_${seen.length}`, status: "completed", output: [] }, reject ? 400 : 200);
    });
    const app = await startApp(upstream.url);
    const seed = await postJson(app.url, "/v1/responses", { model: "fixture", input: "seed healthy target" },
      { "x-compactgate-session": "healthy-session" });
    await seed.text();
    await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
    const request = { model: "fixture", store: false, input: [
      { type: "compaction", id: "cmp_fixture", encrypted_content: "opaque_synthetic_state" },
      { type: "message", role: "user", content: "continue" }
    ] };
    const statuses: number[] = [];
    for (let index = 0; index < 2; index++) {
      const response = await postJson(app.url, "/v1/responses", request, { "x-compactgate-session": "same-state-session" });
      statuses.push(response.status);
      await response.text();
      await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    }
    const eligible = isEligibleGenericProviderStateFailure({ status: 400, responseBody: bytes,
      responseHeaders: { "content-type": "application/json" }, responseBodyTruncated: false,
      errorSummary: error.error.message, streamSummary: null, firstTokenMs: null, clientDisconnectPhase: "none" });
    expect({ eligible, statuses, calls: seen.length }).toEqual({ eligible: true, statuses: [400, 200], calls: 4 });
  });
