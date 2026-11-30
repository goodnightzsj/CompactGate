import { expect, it } from "vitest";
import { compileProviderStateAttempt, stripCompactionItemIds } from "../src/server/provider-state-portability.js";
import { classifyProviderStateFailure } from "../src/server/provider-state-errors.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const answer = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic answer." }] };
const tail = { type: "message", role: "user", content: "Continue using previous context." };

it.each(["conversation-string", "conversation-object", "conversation-null", "local-history"])(
  "does not call unknown server-side conversation history exact: %s", async scenario => {
    const seen: Array<Record<string, unknown>> = [];
    const initial = { type: "message", role: "user", content: "Only the latest visible turn." };
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body.toString());
      seen.push(body);
      if (body.previous_response_id) {
        writeJsonResponse(res, { error: { code: "previous_response_not_found" } }, 400);
      } else writeJsonResponse(res, { id: body.metadata.stage === "seed" ? "resp_seed" : "resp_follow",
        status: "completed", output: [answer], ...(body.conversation ? { conversation: { id: "conv_remote" } } : {}) });
    });
    const app = await startApp(upstream.url, upstream.url, {
      primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 }
    });
    const headers = { "x-compactgate-session": "synthetic-conversation" };
    const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", input: [initial],
      metadata: { stage: "seed" }, ...(scenario === "conversation-string" ? { conversation: "conv_remote" }
        : scenario === "conversation-object" ? { conversation: { id: "conv_remote" } }
          : scenario === "conversation-null" ? { conversation: null } : {}) }, headers);
    expect(seed.status).toBe(200);
    await seed.text();
    await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
    const follow = await postJson(app.url, "/v1/responses", { model: "synthetic", previous_response_id: "resp_seed",
      input: [tail], metadata: { stage: "follow" } }, headers);
    const text = await follow.text();
    if (scenario === "local-history" || scenario === "conversation-null") {
      expect(follow.status).toBe(200);
      expect(follow.headers.get("x-compactgate-context-fidelity")).toBe("exact");
      expect(seen.at(-1)?.input).toEqual([initial, answer, tail]);
    } else {
      expect(follow.status, JSON.stringify({ text, seen, fidelity: follow.headers.get("x-compactgate-context-fidelity") })).toBe(400);
      expect(seen).toHaveLength(2);
    }
  }
);

it.each(["string", "object", "null", "none"])("preserves state referenced by %s conversation", shape => {
  const body = Buffer.from(JSON.stringify({ store: false,
    ...(shape === "string" ? { conversation: "conv_remote" } : shape === "object" ? { conversation: { id: "conv_remote" } }
      : shape === "null" ? { conversation: null } : {}),
    input: [{ type: "compaction", id: "cmp_old", encrypted_content: "opaque-synthetic-state" }, tail]
  }));
  const failure = classifyProviderStateFailure(400, Buffer.from(JSON.stringify({ error: {
    code: "invalid_encrypted_content", param: "input[0].encrypted_content"
  } })))!;
  if (shape === "string" || shape === "object") {
    expect.soft(stripCompactionItemIds(body).removedIds).toBe(0);
    expect(() => compileProviderStateAttempt(body, { strategy: "error_400", errorCode: "invalid_encrypted_content",
      failure, allowCompactionDrop: true })).toThrow("no complete recovery checkpoint");
  } else {
    expect(stripCompactionItemIds(body).removedIds).toBe(1);
    expect(compileProviderStateAttempt(body, { strategy: "error_400", errorCode: "invalid_encrypted_content",
      failure, allowCompactionDrop: true }).metrics.compactionItemsRemoved).toBe(1);
  }
});
