import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import { classifyPrimaryRouteResult } from "../src/server/primary-failover-result.js";
import { createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const keys = ["a", "b"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true }));

it.each([
  { status: 400, outcome: "upstream_http_error", category: "request_shape", blocked: null },
  { status: 422, outcome: "upstream_http_error", category: "request_shape", blocked: null },
  { status: 429, outcome: "upstream_http_error", category: "rate_limit", blocked: 61_000 },
  { status: 200, outcome: "client_cancel", category: "client_cancel", blocked: null },
  { status: 200, outcome: "client_cancel_after_terminal", category: "client_cancel", blocked: null }
] as const)("preserves explicit transport precedence: $status $outcome", ({ status, outcome, category, blocked }) => {
  const result = { status, streamOutcome: outcome, errorSummary: "Synthetic failure", accountFailure: "auth" as const, responseHeaders: {} };
  expect(classifyPrimaryRouteResult(result)).toBe(category);
  const config = structuredClone(DEFAULT_CONFIG);
  config.claude.primary.api_key = config.claude.primary.api_key_env = "";
  config.claude.primary.api_keys = keys;
  const pool = new ClaudeKeyPoolState({ now: () => 1000, random: () => 0 });
  pool.recordResult(pool.select(config, "fixture", {}), result);
  expect(pool.blockState("fixture", "a")).toBe(blocked);
});

it.each(["plain", "codex", "metadata", "oversized"])("only retains bounded protocol failure evidence: %s", async kind => {
  const observer = createOpenAiStreamObserver({ "content-type": "text/event-stream" }, {
    sourceStreamProtocol: kind === "codex" ? "codex" : undefined, maxEventBytes: kind === "oversized" ? 64 : 2048
  })!;
  const error = { code: "invalid_api_key", message: "Credential was revoked." };
  const record = kind === "metadata" ? { type: "response.completed", response: { status: "completed", metadata: { error }, output: [] } }
    : { type: kind === "codex" ? "response.done" : "response.failed", response: { status: "failed", error } };
  observer.observe(Buffer.from(`data: ${JSON.stringify(record)}\n\ndata: [DONE]\n\n`));
  expect((await observer.finish()).accountFailure ?? null).toBe(kind === "metadata" || kind === "oversized" ? null : "auth");
});

it.each(["json", "sse"].flatMap(wire => ["invalid_api_key", "authentication_error", "insufficient_quota"]
  .map(code => ({ wire, code }))))("Codex retires a key rejected by structured account evidence: $wire/$code", async ({ wire, code }) => {
  const used: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    used.push(String(req.headers.authorization));
    if (used.length === 1) {
      const error = { type: "invalid_request_error", code, message: "Credential was revoked." };
      if (wire === "json") return writeJsonResponse(res, { error }, 503);
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_rejected", status: "failed", output: [], error } })}\n\n`);
    }
    writeJsonResponse(res, { id: "resp_success", status: "completed", output: [] });
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", api_keys: keys };
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true },
    profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary } }] } } });
  for (let i = 0; i < 2; i++) {
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", stream: wire === "sse", input: "continue" },
      { "x-compactgate-session": "same-session" });
    await response.text();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    if (i === 0) expect(log.error_summary).toContain("Credential was revoked");
  }
  expect(used).toEqual(["Bearer synthetic-a", "Bearer synthetic-b"]);
});

it.each(["json", "sse"])("Claude retires a key rejected by structured account evidence: %s", async wire => {
  const used: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    used.push(String(req.headers["x-api-key"]));
    if (used.length === 1) {
      const error = { type: "authentication_error", message: "Credential was revoked." };
      if (wire === "json") return writeJsonResponse(res, { type: "error", error }, 401);
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(`event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`);
    }
    writeJsonResponse(res, { type: "message", id: "msg_success", role: "assistant", model: "synthetic",
      content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } });
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url,
    api_key: "", api_key_env: "", upstream_protocol: "anthropic_messages", api_keys: keys } } });
  for (let i = 0; i < 2; i++) {
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 10, stream: wire === "sse",
      messages: [{ role: "user", content: "continue" }] }, { "x-claude-code-session-id": "same-session" });
    await response.text();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    if (i === 0) expect(log.error_summary).toContain("Credential was revoked");
  }
  expect(used).toEqual(["synthetic-a", "synthetic-b"]);
});
