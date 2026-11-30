import http, { type IncomingMessage, type RequestOptions } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentrouterResourceErrorCases } from "./helpers/agentrouter-resource-errors.js";
import { encryptedAgentMessage } from "./helpers/encrypted-agent-message.js";
import { saveCodexProfile, startCapturedOpenAiUpstream } from "./server-openai-failover-helpers.js";
import {
  captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse,
  type CapturedRequest
} from "./helpers/server-test-utils.js";

// Only the socket destination is replaced. Routing, host quirks, HTTP/SSE,
// headers, migration, and logging all run normally, with no external traffic.
const realRequest = http.request;
beforeEach(() => {
  vi.spyOn(http, "request").mockImplementation(((url: URL, options: RequestOptions,
    callback: (response: IncomingMessage) => void) => {
    if (!(url instanceof URL) || url.protocol !== "http:" || !url.port) {
      throw new Error("Test transport only permits the loopback HTTP fixture.");
    }
    const localUrl = new URL(url);
    localUrl.hostname = "127.0.0.1";
    return realRequest(localUrl, { ...options, headers: { ...options.headers, host: url.host } }, callback);
  }) as typeof http.request);
});
afterEach(() => vi.restoreAllMocks());

const compaction = { type: "compaction", id: "cmp_synthetic", encrypted_content: "opaque-synthetic-state" };
const requestBody = (stream = false) => ({
  model: "synthetic-model", store: false, stream,
  input: [
    { type: "message", id: "msg_synthetic", role: "assistant", content: [] },
    compaction,
    { type: "message", role: "user", content: "continue" }
  ]
});
const betaHeaders = { "x-codex-beta-features": "remote_compaction_v2" };

it.each(["agentrouter.org", "relay.example"])("continues the same session on %s after switching profiles", async host => {
  const scope = { type: "additional_tools", role: "developer", tools: [] };
  const user = { role: "user", content: "Use the blue notebook." };
  const tool = { type: "custom_tool_call", name: "lookup", call_id: "lookup1", input: "notebook" };
  const result = { type: "custom_tool_call_output", call_id: "lookup1", output: [{ type: "input_text", text: "blue" }] };
  const history = [scope, user, tool, result];
  const oldState = [{ ...compaction, encrypted_content: "gAAA_fixture_HgA=" }, { type: "reasoning", encrypted_content: "opaque_other", summary: [] }];
  const sourceRequests: CapturedRequest[] = [];
  const source = await startCapturedOpenAiUpstream(sourceRequests, res => writeJsonResponse(res, { id: "resp_a", status: "completed", output: oldState }));
  const seen: CapturedRequest[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const captured = await captureRequest(req); seen.push(captured);
    const input = JSON.parse(captured.body).input;
    if (input.some((v: { type?: string }) => v.type === "compaction")) {
      writeJsonResponse(res, { error: { type: "invalid_request_error", code: null, message: "The encrypted content gAAA...HgA= could not be verified." } }, 400);
    } else writeJsonResponse(res, { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: input.at(-1).output[0].text }] }] });
  });
  const targetUrl = upstream.url.replace("127.0.0.1", host);
  const app = await startApp(source.url, source.url);
  const a = await saveCodexProfile(app.url, source.url, "fixture-a", source.url);
  const b = await saveCodexProfile(app.url, targetUrl, "fixture-b", targetUrl);
  const apply = (id: string) => postJson(app.url, "/api/config/profiles/apply", { scope: "codex", profile_id: id });
  const headers = { "x-compactgate-session": "same-visible-history" };
  expect((await apply(a)).status).toBe(200);
  const first = await postJson(app.url, "/v1/responses", { store: false, model: "fixture", input: [user] }, headers);
  const { output } = await first.json();
  expect(output).toEqual(oldState);
  await waitForLogEntry(app.url, e => e.request_id === first.headers.get("x-compactgate-request-id"));
  expect((await apply(b)).status).toBe(200);
  const request = { store: false, model: "fixture", input: [
    { ...scope, id: "tools_old" }, user, ...output, { ...tool, id: "call_old" }, { ...result, id: "result_old" }
  ] };
  for (let turn = 1; turn <= 2; turn++) {
    const response = await postJson(app.url, "/v1/responses", request, headers);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("blue");
    await waitForLogEntry(app.url, e => e.request_id === response.headers.get("x-compactgate-request-id"));
    expect(seen).toHaveLength(3 * turn);
    expect(JSON.parse(seen.at(-1)!.body).input).toEqual(history);
    expect(seen.every(r => r.headers.host?.startsWith(host + ":"))).toBe(true);
    expect(seen.every(r => r.headers.authorization === "Bearer fixture-b-token")).toBe(true);
    expect(sourceRequests).toHaveLength(1);
  }
});

describe.each(["agentrouter.org", "api.anyrouter.top", "relay.example", "127.0.0.1"])("%s encrypted compaction recovery without retention", host => {
  it.each([false, true])("returns an unlocated rejection after a targeted probe without losing other history or caching (stream=%s)", async stream => {
    const sent: CapturedRequest[] = [];
    const repeat = { type: "message", role: "user", content: "Keep both occurrences." };
    const body = { model: "synthetic-model", store: false, stream, input: [
      { type: "additional_tools", tools: [] }, repeat, { ...repeat },
      compaction,
      { type: "reasoning", encrypted_content: "opaque-reasoning", summary: [], content: null },
      encryptedAgentMessage,
      { type: "function_call", call_id: "call_lookup", name: "lookup", arguments: "{}" },
      { type: "function_call_output", call_id: "call_lookup", output: "eu-west-2" },
      { type: "custom_tool_call", call_id: "call_check", name: "check", input: "eu-west-2" },
      { type: "custom_tool_call_output", call_id: "call_check", output: "confirmed" },
      { type: "message", role: "user", content: "Continue with the confirmed region." }
    ] };
    const rejection = (located: boolean) => ({ error: { type: "invalid_request_error", code: null, param: "",
      message: `OpenAI Responses bad request: The encrypted content${located ? " for item cmp_synthetic" : ""} could not be verified. Reason: Encrypted content could not be decrypted or parsed. [hub-] [trace_id=synthetic]`
    } });
    const upstream = await startUpstream(async (req, res) => {
      sent.push(await captureRequest(req));
      const input = JSON.parse(sent.at(-1)!.body).input;
      if (input.some((item: { type: string }) => item.type === "reasoning")) {
        res.writeHead(400, { "content-type": "application/json", "content-encoding": "gzip" });
        res.end(gzipSync(JSON.stringify(rejection(input.some((item: { id?: string }) => item.id === compaction.id)))));
        return;
      }
      const response = { id: "resp_recovered", status: "completed", output: [{ type: "message", role: "assistant",
        content: [{ type: "output_text", text: "eu-west-2" }] }] };
      if (!stream) writeJsonResponse(res, response);
      else { res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`); }
    });
    const app = await startApp(upstream.url.replace("127.0.0.1", host), undefined, {
      primary: { api_key: "synthetic-key" }, primary_failover: { state_recovery_retention_hours: 0 }
    });
    const headers = { ...betaHeaders, "x-compactgate-session": "encrypted-recovery-session" };
    const response = await postJson(app.url, "/v1/responses", body, headers);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(rejection(false));
    expect(response.headers.get("x-compactgate-state-recovery")).toBe("unavailable");
    expect(sent).toHaveLength(2);
    const idOnly = JSON.parse(sent[0].body);
    delete idOnly.input[3].id;
    expect(JSON.parse(sent[1].body)).toEqual(idOnly);
    const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.provider_state_portability).toMatchObject({ trigger: "explicit_400", attempts: [
      { status: 400, error_code: "invalid_encrypted_content" },
      { status: 400, fidelity: "exact", migration_counts: { providerItemIdsRemoved: 1, compactionItemsRemoved: 0,
        encryptedReasoningFieldsRemoved: 0, encryptedAgentMessageBlocksRemoved: 0 } }
    ] });
    const next = await postJson(app.url, "/v1/responses", body, headers);
    expect(next.status).toBe(400);
    expect(next.headers.get("x-compactgate-state-recovery")).toBe("unavailable");
    expect(await next.json()).toEqual(rejection(false));
    expect(sent).toHaveLength(4);
    expect(sent[2].body).toBe(sent[0].body);
    expect(sent[3].body).toBe(sent[1].body);
    for (const request of sent) {
      expect(request.headers.host).toBe(sent[0].headers.host);
      expect(request.headers.authorization).toBe("Bearer synthetic-key");
      expect(request.headers["x-codex-beta-features"]).toBe("remote_compaction_v2");
      expect(Number(request.headers["content-length"])).toBe(Buffer.byteLength(request.body));
    }
  });
});

describe("diagnostic decorations never authorize recovery on their own", () => {
  it.each([
    "[hub-] Gateway error: The encrypted content was not rejected. [trace_id=synthetic]",
    "[hub-] The user wrote: The encrypted content could not be verified. [trace_id=synthetic]",
    "The encrypted content could not be verified. [trace_id=first] [trace-id=second]"
  ])("preserves the original HTTP error and all provider state: %s", async message => {
    const sent: CapturedRequest[] = [];
    const error = { error: { type: "invalid_request_error", code: null, message } };
    const upstream = await startUpstream(async (req, res) => {
      sent.push(await captureRequest(req));
      writeJsonResponse(res, error, 400);
    });
    const app = await startApp(upstream.url, undefined, { primary: { api_key: "synthetic-key" } });
    const response = await postJson(app.url, "/v1/responses", requestBody(), betaHeaders);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(error);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body)).toEqual(requestBody());
  });
});

describe.each(["agentrouter.org", "anyrouter.top", "api.anyrouter.top", "relay.example", "127.0.0.1"].flatMap(
  (host) => agentrouterResourceErrorCases.map((fixture) => ({ host, ...fixture }))
))("$host recovery through the HTTP proxy ($name)", ({ host, response: upstreamError }) => {
  it.each([false, true])("preserves context and the selected upstream before a successful stream=%s retry", async (stream) => {
    const sent: CapturedRequest[] = [];
    const responseBody = { id: "resp_synthetic", object: "response", model: "synthetic-model", status: "completed", output: [] };
    const upstream = await startUpstream(async (req, res) => {
      sent.push(await captureRequest(req));
      if (sent.length === 1) {
        res.writeHead(400, { "content-type": "application/json", "content-encoding": "gzip" });
        res.end(gzipSync(JSON.stringify(upstreamError)));
      } else if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: responseBody })}\n\n`);
      } else {
        writeJsonResponse(res, responseBody);
      }
    });
    const app = await startApp(upstream.url.replace("127.0.0.1", host), undefined, {
      primary: { api_key: "synthetic-key" }
    });
    const response = await postJson(app.url, "/v1/responses", requestBody(stream), betaHeaders);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain("resp_synthetic");
    expect(text).not.toContain("different Azure OpenAI resource");
    expect(sent).toHaveLength(2);
    const first = JSON.parse(sent[0].body);
    const second = JSON.parse(sent[1].body);
    const expectedFirst = requestBody(stream);
    if (host === "agentrouter.org") delete expectedFirst.input[0].id;
    expect(first).toEqual(expectedFirst); // anyrouter has no proactive ID cleanup
    expect(first.input[1]).toEqual(compaction);
    delete first.input[1].id;
    expect(second).toEqual(first);
    for (const request of sent) {
      expect(request.url).toBe("/v1/responses");
      expect(request.headers.authorization).toBe("Bearer synthetic-key");
      expect(request.headers["x-codex-beta-features"]).toBe("remote_compaction_v2");
      expect(Number(request.headers["content-length"])).toBe(Buffer.byteLength(request.body));
    }
    expect(sent[0].headers.host).toBe(sent[1].headers.host);
    const log = await waitForLogEntry(app.url, (entry) => entry.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.status).toBe(200);
    expect(log.stream_outcome).toBe("success");
    expect(log.provider_state_portability).toMatchObject({
      decision: "recovery", trigger: "explicit_400", target_state_free_success: false,
      attempts: [
        { strategy: "original", status: 400, error_code: null },
        { strategy: "error_400", status: 200, fidelity: "exact", migration_counts: {
          providerItemIdsRemoved: 1, compactionItemsRemoved: 0, encryptedReasoningFieldsRemoved: 0
        } }
      ]
    });
  });

  it.each(["changed", "same"])("preserves the %s error after only its permitted recovery attempts", async (kind) => {
    const sent: CapturedRequest[] = [];
    const secondError = kind === "same" ? upstreamError
      : { error: { code: "invalid_encrypted_content", message: "synthetic second failure" } };
    const upstream = await startUpstream(async (req, res) => {
      sent.push(await captureRequest(req));
      writeJsonResponse(res, sent.length === 1 ? upstreamError : secondError, 400);
    });
    const app = await startApp(upstream.url.replace("127.0.0.1", host));
    const response = await postJson(app.url, "/v1/responses", requestBody(true), betaHeaders);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(secondError);
    expect(sent).toHaveLength(kind === "same" ? 2 : 3);
    expect(JSON.parse(sent[1].body).input[1]).toEqual({ type: "compaction", encrypted_content: compaction.encrypted_content });
    if (kind === "changed") {
      const expected = JSON.parse(sent[1].body);
      expected.input.splice(1, 1);
      expect(JSON.parse(sent[2].body)).toEqual(expected);
    }
  });

  it.each(["disabled", "success"])("keeps existing behavior for %s", async (scenario) => {
    const sent: CapturedRequest[] = [];
    const upstream = await startUpstream(async (req, res) => {
      sent.push(await captureRequest(req));
      writeJsonResponse(res, scenario === "success" ? { output: [] } : upstreamError, scenario === "success" ? 200 : 400);
    });
    const app = await startApp(upstream.url.replace("127.0.0.1", host), undefined, {
      primary_failover: { state_portability: scenario === "disabled" ? "off" : "recover_on_error" }
    });
    const response = await postJson(app.url, "/v1/responses", requestBody(), betaHeaders);
    expect(response.status).toBe(scenario === "success" ? 200 : 400);
    await response.text();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body).input[1]).toEqual(compaction);
  });
});
