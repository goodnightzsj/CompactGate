import { describe, expect, it } from "vitest";
import { runProviderStateMigration } from "../src/server/provider-state-migration.js";
import { compileProviderStateAttempt } from "../src/server/provider-state-portability.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";

function result(status: number): BufferedUpstreamResult {
  return { status, errorSummary: status >= 400 ? "Upstream failed" : null,
    responseBody: Buffer.from(JSON.stringify(status >= 400 ? { error: { message: "Upstream failed" } } : { status: "completed", output: [] })),
    responseBodyTruncated: false, responseHeaders: { "content-type": "application/json" },
    firstTokenMs: 1, streamSummary: null, clientDisconnectPhase: "none" };
}

describe("cross-domain recovery preserves tool correlations", () => {
  it.each([
    { name: "function", pair: [
      { type: "function_call", id: "fc_old", call_id: "call_1", name: "lookup", arguments: "{}" },
      { type: "function_call_output", id: "out_old", call_id: "call_1", output: "answer 42" }
    ], expected: [
      { type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "answer 42" }
    ] },
    { name: "custom-tool", pair: [
      { type: "custom_tool_call", id: "ctc_old", call_id: "call_custom", name: "lookup", input: "query" },
      { type: "custom_tool_call_output", id: "out_old", call_id: "call_custom", output: "answer 42" }
    ], expected: [
      { type: "custom_tool_call", call_id: "call_custom", name: "lookup", input: "query" },
      { type: "custom_tool_call_output", call_id: "call_custom", output: "answer 42" }
    ] },
    { name: "local-shell", pair: [
      { type: "local_shell_call", id: "ls_old", call_id: "call_shell", action: { type: "exec", command: ["pwd"], env: {} }, status: "completed" },
      { type: "local_shell_call_output", id: "call_shell", output: "/fixture/work" }
    ], expected: [
      { type: "local_shell_call", id: "ls_old", call_id: "call_shell", action: { type: "exec", command: ["pwd"], env: {} }, status: "completed" },
      { type: "local_shell_call_output", id: "call_shell", output: "/fixture/work" }
    ] },
    { name: "mcp-approval", pair: [
      { type: "mcp_approval_request", id: "approval_1", name: "read", arguments: "{}", server_label: "fixture" },
      { type: "mcp_approval_response", approval_request_id: "approval_1", approve: true }
    ], expected: [
      { type: "mcp_approval_request", id: "approval_1", name: "read", arguments: "{}", server_label: "fixture" },
      { type: "mcp_approval_response", approval_request_id: "approval_1", approve: true }
    ] }
  ])("$name", async ({ pair, expected }) => {
    const user = { type: "message", role: "user", content: "Continue using the tool result" };
    const canonical = Buffer.from(JSON.stringify({ store: false, input: [
      { type: "reasoning", encrypted_content: null, summary: [] }, ...pair, user
    ] }));
    const bodies: Array<{ input: unknown[] }> = [];
    const recovery = await runProviderStateMigration({ canonicalBody: canonical, targetStateDomain: "new-domain",
      canReplay: () => true, startGenericRecovery: () => "profile_switch_failure",
      send: async body => { bodies.push(JSON.parse(body.toString())); return result(bodies.length < 3 ? 502 : 200); }
    });
    expect(recovery.attempts.map(attempt => attempt.strategy)).toEqual(["original", "cpa", "cross_domain"]);
    expect(bodies.at(-1)?.input).toEqual([...expected, user]);
  });

  it("removes genuinely orphaned tools while preserving unknown IDs", () => {
    const unknown = { type: "future_item", id: "future_1", payload: "opaque" };
    const message = { type: "message", id: "msg_1", role: "user", content: "continue" };
    const compiled = compileProviderStateAttempt(Buffer.from(JSON.stringify({ store: false, input: [
      { type: "local_shell_call", id: "ls_1", call_id: "missing_output" },
      { type: "local_shell_call_output", id: "missing_call", output: "orphan" },
      { type: "function_call_output", call_id: "missing_function", output: "orphan" },
      unknown, message
    ] })), { strategy: "cross_domain" });
    expect(JSON.parse(compiled.body.toString()).input).toEqual([
      unknown, { type: "message", role: "user", content: "continue" }
    ]);
    expect(compiled.metrics.orphanToolItemsRemoved).toBe(3);
    expect(compiled.metrics.providerItemIdsRemoved).toBe(1);
  });
});
