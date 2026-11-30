import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { completedResponseOutput, rememberProviderCheckpoint, restoreProviderCheckpoint } from "../src/server/provider-state-checkpoints.js";
import { ProviderStateRecoveryStore } from "../src/server/provider-state-recovery-store.js";
import { createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";

const answer = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

it.each(["single", "identical", "changed-output", "changed-id"])("checks all completed envelopes before retaining %s", async kind => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ProviderStateRecoveryStore(db);
    store.configureRetention(1);
    const first = { id: "resp_first", status: "completed", output: [answer("Deploy to eu-west-2.")] };
    const second = kind === "changed-output" ? { ...first, output: [answer("Deploy to us-east-1.")] }
      : kind === "changed-id" ? { ...first, id: "resp_second" } : first;
    const data = [first, ...(kind === "single" ? [] : [second])]
      .map(response => `data: ${JSON.stringify({ type: "response.completed", response })}\n\n`).join("");
    const headers = { "content-type": "text/event-stream" };
    const observer = createOpenAiStreamObserver(headers)!;
    observer.observe(Buffer.from(data));
    const result: BufferedUpstreamResult = { status: 200, responseBody: Buffer.from(data), responseHeaders: headers,
      responseBodyTruncated: false, errorSummary: null, firstTokenMs: 1, streamSummary: await observer.finish(), clientDisconnectPhase: "none" };
    const output = completedResponseOutput(result);
    const remembered = rememberProviderCheckpoint({ store, checkpointGeneration: store.checkpointGeneration, conversationHash: "fixture",
      retentionHours: 1, requestBody: Buffer.from(JSON.stringify({ input: "Choose a deployment region." })), result, mode: "remote_v2" });
    if (kind === "changed-output" || kind === "changed-id") {
      expect.soft(output).toBeNull();
      expect.soft(remembered).toBe(false);
      expect.soft(Boolean(restoreProviderCheckpoint(store, "fixture", Buffer.from(JSON.stringify({ previous_response_id: "resp_first", input: "continue" })), 1))).toBe(false);
    } else {
      expect(output).toEqual(first.output);
      expect(remembered).toBe(true);
      expect(restoreProviderCheckpoint(store, "fixture", Buffer.from(JSON.stringify({ previous_response_id: "resp_first", input: "continue" })), 1)).not.toBeNull();
    }
  } finally { db.close(); }
});

it.each([
  [false, "missing-fields", true],
  [false, "created-id-conflict", false],
  [false, "empty-and-full", false],
  [true, "identical", true],
  [true, "conflicting-output", false],
  [true, "conflicting-id", false],
  [true, "empty-with-items", true],
  [true, "empty-after-full-with-items", true],
  [true, "empty-before-full-with-items", true],
  [true, "empty-after-full", false],
  [true, "empty-only", true]
] as const)("checks terminal consistency with Codex=%s, %s", async (codex, scenario, valid) => {
  const item = answer("Original answer.");
  const full = { id: "resp_first", status: "completed", output: [item] };
  const type = codex ? "response.done" : "response.completed";
  const terminal = (response: Record<string, unknown>) => ({ type, response });
  const events: Record<string, unknown>[] = [];
  if (scenario === "created-id-conflict") events.push({ type: "response.created", response: { id: "resp_other" } });
  if (scenario.includes("with-items")) events.push({ type: "response.output_item.done", output_index: 0, item });
  if (scenario === "empty-before-full-with-items") events.push(terminal({ ...full, output: [] }));
  if (scenario === "empty-with-items" || scenario === "empty-only") events.push(terminal({ ...full, output: [] }));
  else events.push(terminal(full));
  if (scenario === "missing-fields") events.push(terminal({ status: "completed" }));
  if (scenario === "identical") events.push(terminal(full));
  if (scenario === "conflicting-output") events.push(terminal({ ...full, output: [answer("Conflicting answer.")] }));
  if (scenario === "conflicting-id") events.push(terminal({ ...full, id: "resp_other" }));
  if (["empty-and-full", "empty-after-full", "empty-after-full-with-items"].includes(scenario)) events.push(terminal({ ...full, output: [] }));
  const body = Buffer.from(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  const headers = { "content-type": "text/event-stream" };
  const observer = createOpenAiStreamObserver(headers)!;
  observer.observe(body);
  const result: BufferedUpstreamResult = { status: 200, responseBody: body, responseHeaders: headers,
    responseBodyTruncated: false, errorSummary: null, firstTokenMs: 1, streamSummary: await observer.finish(), clientDisconnectPhase: "none" };
  expect(completedResponseOutput(result, codex)).toEqual(valid ? scenario === "empty-only" ? [] : [item] : null);
});
