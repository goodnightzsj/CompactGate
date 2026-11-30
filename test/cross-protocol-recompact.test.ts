import { expect, it } from "vitest";
import { encodeCompactGateCompactionSummary } from "../src/server/protocol-conversion.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([0, 1].flatMap(retention => ["opaque", "cg1"].flatMap(state =>
  ["primary", "local", "remote_v1"].map(mode => ({ retention, state, mode })))))
  ("uses saved input across protocol switches: retention=$retention state=$state mode=$mode", async ({ retention, state, mode }) => {
  const seen: Array<{ path?: string; body: Record<string, unknown> }> = [];
  const original = { type: "message", role: "user", content: "The correct region is eu-west-2. Preserve this deployment fact." };
  const compact = { type: "compaction", id: "cmp_recompact", encrypted_content: state === "opaque"
    ? "synthetic-opaque-recompact-state" : encodeCompactGateCompactionSummary(original.content) };
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body);
    seen.push({ path: req.url, body });
    if (req.url === "/v1/responses/compact") {
      writeJsonResponse(res, { id: "cmp_response", object: "response.compaction", output: [compact] });
    } else {
      writeJsonResponse(res, { id: "msg_translated", type: "message", role: "assistant", content: [
        body.context_management ? { type: "compaction", content: "The correct region remains eu-west-2. Continue the deployment task." }
          : { type: "text", text: "The correct region is eu-west-2." }
      ], stop_reason: "end_turn" });
    }
  });
  const app = await startApp(upstream.url, upstream.url, { compact: { upstream_mode: "primary", model_template: "{model}" },
    primary_failover: { auto_schedule: false, state_recovery_retention_hours: retention } });
  const headers = { "x-compactgate-session": "recompact-across-protocol" };
  const first = await postJson(app.url, "/v1/responses/compact", { model: "synthetic", store: false, input: [original] }, headers);
  expect(first.status).toBe(200);
  await first.text();
  await waitForLogEntry(app.url, row => row.request_id === first.headers.get("x-compactgate-request-id"));
  await app.config.patch({ primary: { upstream_protocol: "anthropic_messages" } });
  const response = await postJson(app.url, mode === "remote_v1" ? "/v1/responses/compact" : "/v1/responses", { model: "synthetic", store: false,
    input: [compact, { type: "message", role: "user", content: "Continue preserving the deployment fact." }] },
    { ...headers, ...(mode === "local" ? { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) } : {}) });
  const text = await response.text();
  const recoverable = state === "cg1" || retention > 0;
  expect(response.ok, JSON.stringify({ status: response.status, text, seen })).toBe(recoverable);
  expect(seen).toHaveLength(recoverable ? 2 : 1);
  if (recoverable) {
    expect(seen.at(-1)?.path).toBe("/v1/messages");
    expect(JSON.stringify(seen.at(-1)?.body.messages)).toContain("eu-west-2");
    if (retention && state === "opaque" && mode !== "primary") {
      expect(response.headers.get("x-compactgate-context-fidelity")).toBe("exact");
      await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
      const result = JSON.parse(text);
      const followup = await postJson(app.url, mode === "local" ? "/v1/responses" : "/v1/responses/compact", { model: "synthetic", store: false,
        ...(mode === "local" ? { previous_response_id: result.id, input: "Continue again." }
          : { input: [...result.output, { type: "message", role: "user", content: "Continue again." }] })
      }, headers);
      expect(followup.status, await followup.text()).toBe(200);
      expect(seen).toHaveLength(3);
      expect(JSON.stringify(seen.at(-1)?.body.messages)).toContain(original.content);
    }
  }
});
