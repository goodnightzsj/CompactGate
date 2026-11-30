import { describe, expect, it } from "vitest";
import { runProviderStateMigration } from "../src/server/provider-state-migration.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const cmp = { type: "compaction", id: "cmp_old", encrypted_content: "gAAA_fake_compaction_HgA=" };
const idFree = { type: cmp.type, encrypted_content: cmp.encrypted_content };
const user = { role: "user", content: "Use the blue notebook." };
const reasoning = { type: "reasoning", id: "rs_old", encrypted_content: "gAAA_fake_reasoning", summary: [] };
const agentText = { type: "input_text", text: "Visible note." };
const agent = { type: "agent_message", content: [agentText, { type: "encrypted_content", encrypted_content: "gAAA_fake_agent" }] };
const call = { type: "function_call", name: "lookup", call_id: "pair", arguments: '{"key":"notebook"}' };
const result = { type: "function_call_output", call_id: "pair", output: '{"encrypted_content":"business data"}' };
const visible = [user, { ...agent, content: [agentText] }, call, result];
const input = [user, cmp, reasoning, agent, call, result];
const masked = { error: { type: "invalid_request_error", code: "invalid_request_unclassified", param: "",
  message: "The encrypted content gAAA...HgA= could not be verified." } };
const generic = { error: { ...masked.error, message: "模型服务调用失败" } };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("request-local visible-history retry", () => {
  it.each(["turn", "precise", "early-sse", "remote_v2", "missing-compaction", "old-compaction", "wrong-transport", "explicit-failure"])("validates the final %s after two matching rejections", async mode => {
    const trigger = ["remote_v2", "missing-compaction", "old-compaction", "wrong-transport", "explicit-failure"].includes(mode) ? [{ type: "compaction_trigger" }] : [];
    const original = { model: "fixture", store: false, stream: true, input: [...input, ...trigger] };
    const sent: unknown[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      sent.push(body);
      if (body.input.some((v: { type?: string }) => v.type === "compaction")) {
        if (mode === "early-sse") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ type: "error", error: masked.error })}\n\n`);
        } else writeJsonResponse(res, mode === "precise" && sent.length === 2
          ? { error: { code: "invalid_encrypted_content", param: "input[1].encrypted_content" } } : masked, 400);
        return;
      }
      const output = mode === "old-compaction" ? [idFree] : trigger.length && mode !== "missing-compaction" ? [{ type: "compaction", encrypted_content: "fresh-fixture-state" }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: body.input[0].content }] }];
      if (mode === "wrong-transport") return writeJsonResponse(res, { status: "completed", output });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mode === "explicit-failure") {
        res.end('data: {"type":"response.failed","response":{"status":"failed","error":{"message":"fixture rejected the final request"}}}\n\n');
        return;
      }
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output } })}\n\n`);
    });
    const app = await startApp(upstream.url);
    const response = await postJson(app.url, "/v1/responses", original, { "x-compactgate-session": "stateless-test" });
    const text = await response.text();
    if (mode === "explicit-failure") {
      expect(response.status).toBe(200);
      expect(text).toContain("fixture rejected the final request");
      expect(response.headers.get("x-compactgate-state-recovery")).not.toBe("recovered");
      expect(sent).toHaveLength(3);
      return;
    }
    if (["missing-compaction", "old-compaction", "wrong-transport"].includes(mode)) {
      expect(response.status).toBe(502);
      expect(text).not.toContain("response.completed");
      expect(response.headers.get("x-compactgate-state-recovery")).not.toBe("recovered");
      const log = await waitForLogEntry(app.url, e => e.status === 502);
      expect(log).toMatchObject({ upstream_status: 200, stream_outcome: "upstream_stream_incomplete" });
      expect(log.provider_state_portability?.attempts.map(a => a.status)).toEqual([400, 400, 200]);
      return;
    }
    expect(response.status).toBe(200);
    expect(text).toContain(trigger.length ? "fresh-fixture-state" : user.content);
    expect(response.headers.get("x-compactgate-context-fidelity")).toBe("degraded");
    expect(sent).toEqual([original, { ...original, input: [user, idFree, ...input.slice(2), ...trigger] },
      { ...original, input: [...visible, ...trigger] }]);
    const log = await waitForLogEntry(app.url, e => e.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.provider_state_portability?.attempts.map(a => a.status)).toEqual(mode === "early-sse" ? [200, 200, 200] : [400, 400, 200]);
    expect(log.provider_state_portability?.attempts.at(-1)?.migration_counts).toMatchObject({
      compactionItemsRemoved: 1, reasoningItemsRemoved: 1, encryptedAgentMessageBlocksRemoved: 1 });
    if (trigger.length) expect(log.compaction_diagnostics).toMatchObject({ request_trigger_count: 1, response_item_count: 1 });
  });

  it.each(["third-fails", "generic-first", "generic-second", "lost-target", "cached", "no-id", "no-user", "orphan",
    "wrong-pair", "duplicate", "later-user-empty", "only-continue", "conflicting-param", "other-window", "opaque-agent", "stored", "remote-reference"])(
    "only spends the final send when independently authorized: %s", async mode => {
      const items: unknown[] = [mode === "no-id" ? idFree : cmp, reasoning, agent, call, result];
      if (mode !== "no-user") items.unshift(user);
      if (mode === "orphan") items.push({ ...call, call_id: "pending" });
      if (mode === "wrong-pair") items[items.indexOf(result)] = { ...result, type: "custom_tool_call_output" };
      if (mode === "duplicate") items.push(result);
      if (mode === "later-user-empty") items.push({ role: "user", content: [] });
      if (mode === "only-continue") items.splice(0, items.length, cmp, reasoning, { role: "user", content: "继续" }, { type: "compaction_trigger" });
      if (mode === "other-window") items.push({ ...cmp, id: "other", encrypted_content: "other" });
      if (mode === "opaque-agent") items.push({ type: "agent_message", content: [agent.content[1]] });
      const canonical = encode({ store: mode === "stored", ...(mode === "remote-reference" ? { conversation: "conv_test" } : {}), input: items });
      const sent: Buffer[] = [], finalError = encode({ error: { code: "permission_denied" } });
      const run = await runProviderStateMigration({ canonicalBody: canonical, targetStateDomain: "B", canReplay: () => true,
        startGenericRecovery: () => "profile_switch_failure",
        cachedPolicy: mode === "cached" ? { base: "original", failure: null, stripCompactionIds: true,
          priorEncryptedFailures: [], rejectedCompaction: false, unavailable: false } : null,
        send: async body => {
          sent.push(body);
          const reply = mode === "conflicting-param" && sent.length === 2
            ? { error: { code: "invalid_encrypted_content", message: "The encrypted content gAAA_fake_compaction_HgA= could not be verified.", param: "input[2].encrypted_content" } }
            : mode === "generic-first" && sent.length === 1 || mode === "generic-second" && sent.length > 1 ? generic :
            mode === "lost-target" && sent.length > 1 ? { error: { ...masked.error, message: "The encrypted content could not be verified." } } : masked;
          return { status: sent.length >= 3 ? 403 : 400, responseHeaders: {}, responseBody: sent.length >= 3 ? finalError : encode(reply),
            responseBodyTruncated: false, firstTokenMs: null, errorSummary: "upstream rejection", streamSummary: null, clientDisconnectPhase: "none" };
        } });
      if (mode === "third-fails") {
        expect(sent).toHaveLength(3);
        expect(run.result.responseBody).toEqual(finalError);
      } else {
        expect(sent.length).toBeLessThanOrEqual(2);
        expect(sent.every(bytes => JSON.parse(bytes.toString()).input.some((v: { type?: string }) => v.type === "compaction"))).toBe(true);
      }
      expect(run.policy).toBeUndefined();
    });
});
