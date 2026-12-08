import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { compileProviderStateAttempt, ProviderStateRecoveryUnavailableError } from "../src/server/provider-state-portability.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const toolOutput = { type: "function_call_output", call_id: "remote_call", output: "42" };

it.each(["conv_remote", { id: "conv_remote" }])("retains remote tool output during explicit reasoning repair: %j", conversation => {
  const input = [toolOutput, { type: "reasoning", encrypted_content: "synthetic-rejected-seal", summary: [] }];
  const canonical = Buffer.from(JSON.stringify({ conversation, input }));
  const result = compileProviderStateAttempt(canonical, { strategy: "error_400", errorCode: "invalid_encrypted_content" });
  expect(JSON.parse(result.body.toString())).toEqual({ conversation, input: [toolOutput] });
  expect(() => compileProviderStateAttempt(canonical, { strategy: "error_400", priorStrategy: "cross_domain",
    errorCode: "invalid_encrypted_content" })).toThrow(ProviderStateRecoveryUnavailableError);
});

it.each(["string", "object", "previous-response", "null", "none"])("keeps remote history boundaries during strict compilation: %s", shape => {
  const body = Buffer.from(JSON.stringify({ model: "synthetic", input: [toolOutput],
    ...(shape === "string" ? { conversation: "conv_remote" } : shape === "object" ? { conversation: { id: "conv_remote" } }
      : shape === "previous-response" ? { previous_response_id: "resp_remote" } : shape === "null" ? { conversation: null } : {}) }));
  const compile = () => compileProviderStateAttempt(body, { strategy: "cross_domain", targetStateDomain: "synthetic-target" });
  if (["string", "object", "previous-response"].includes(shape)) expect(compile).toThrow(ProviderStateRecoveryUnavailableError);
  else expect(compile().metrics.orphanToolItemsRemoved).toBe(1);
});

it.each(["string", "object", "previous-response"])("does not silently lose a remote tool result in HTTP recovery: %s", async shape => {
  const seen: Array<Record<string, unknown>> = [];
  let rejectOriginal = false;
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body);
    seen.push(body);
    if (rejectOriginal && Array.isArray(body.input) && body.input.some((item: Record<string, unknown>) => item.type === "function_call_output")) {
      return writeJsonResponse(res, { error: { message: "Synthetic gateway failed before generation." } }, 502);
    }
    writeJsonResponse(res, { id: `resp_${seen.length}`, status: "completed", output: [] });
  });
  const app = await startApp(upstream.url, undefined, { primary_failover: { auto_schedule: false },
    profile_scopes: { codex: { active_profile_id: "a", profiles: ["a", "b"].map(id => ({ id, name: id, config: {
      primary: { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "synthetic", api_key_env: "", state_domain_id: id },
      compact: DEFAULT_CONFIG.compact
    } })) } } });
  const send = async (profile: string, session: string, body: unknown) => {
    const response = await postJson(app.url, "/v1/responses", body, { "x-compactgate-profile": profile, "x-compactgate-session": session });
    await response.text();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    return { status: response.status, log };
  };
  const reference = shape === "string" ? { conversation: "conv_remote" } : shape === "object"
    ? { conversation: { id: "conv_remote" } } : { previous_response_id: "resp_remote" };
  expect((await send("a", "bound-session", { model: "synthetic", ...reference, input: [{ role: "user", content: "Prepare tool" }] })).status).toBe(200);
  expect((await send("b", "health-session", { model: "synthetic", input: "Seed health" })).status).toBe(200);
  seen.length = 0;
  rejectOriginal = true;
  const result = await send("b", "bound-session", { model: "synthetic", ...reference, input: [toolOutput] });
  expect.soft(result.status, JSON.stringify({ seen, portability: result.log.provider_state_portability })).toBe(502);
  expect.soft(seen).toHaveLength(1);
  expect.soft(seen.every(body => JSON.stringify(body.input).includes("remote_call"))).toBe(true);
});
