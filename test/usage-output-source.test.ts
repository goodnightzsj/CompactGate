import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { resolveLogDatabasePath } from "../src/server/logger.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { mergeUsage } from "../src/server/usage-merge.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { displayTotalTokens } from "../src/ui/logs/log-token-metrics.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each([
  { name: "new complete standard count", next: { completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 3 } }, output: 9, reasoning: 3 },
  { name: "new complete standard count without repeating reasoning", next: { completion_tokens: 9 }, output: 9, reasoning: 2 },
  { name: "new output alias with reported total", next: { output_tokens: 9, reasoning_tokens: 3, total_tokens: 19 }, output: 9, reasoning: 3 },
  { name: "candidate breakdown refresh control", next: { completion_tokens: 9, candidate_tokens: 6, reasoning_tokens: 3 }, output: 9, reasoning: 3 },
  { name: "zero padding control", next: { completion_tokens: 0 }, output: 7, reasoning: 2 }
])("takes the newest output evidence: $name", ({ next, output, reasoning }) => {
  const usage = mergeUsage(normalizeUsageRecord({ prompt_tokens: 10, candidate_tokens: 5, thinking_tokens: 2 }), normalizeUsageRecord(next));
  expect(usage).toMatchObject({ inputTokens: 10, outputTokens: output, reasoningTokens: reasoning, totalTokens: 10 + output });
});

it.each([
  { next: { thinking_tokens: 3 }, output: 9 },
  { next: { completion_tokens: 0, thinking_tokens: 3 }, output: 9 },
  { next: { candidate_tokens: 0, thinking_tokens: 3 }, output: 9 },
  { next: { completion_tokens: 0, candidate_tokens: 0, thinking_tokens: 3 }, output: 9 },
  { next: { candidate_tokens: 6, thinking_tokens: 4 }, output: 10 },
  { next: { completion_tokens: 9, candidate_tokens: 6, thinking_tokens: 4 }, output: 10 }
])("does not reactivate superseded candidates on sparse or zero-padded frames: $next", ({ next, output }) => {
  const early = normalizeUsageRecord({ prompt_tokens: 10, candidate_tokens: 5, thinking_tokens: 2 });
  const complete = mergeUsage(early, normalizeUsageRecord({ completion_tokens: 9 }));
  const actual = mergeUsage(complete, normalizeUsageRecord(next));
  expect(actual).toMatchObject({ inputTokens: 10, outputTokens: output, totalTokens: 10 + output });
});

it.each(["chat", "responses", "anthropic"].flatMap(client => [false, true].map(earlyCandidate => ({ client, earlyCandidate }))))(
  "keeps client wire and logged output aligned when the last frame replaces candidate aliases ($client, earlyCandidate=$earlyCandidate)", async ({ client, earlyCandidate }) => {
  const parts = [
    ...(earlyCandidate ? [{ input_tokens: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2 }] : []),
    { prompt_tokens: 10, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 3 } }
  ];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(parts.map((usage, index) => `data: ${JSON.stringify({ id: "chat_output_source", model: "synthetic",
      choices: [{ index: 0, delta: { content: index === 0 ? "answer" : "" },
        finish_reason: index === parts.length - 1 ? "stop" : null }], usage })}\n\n`).join("") + "data: [DONE]\n\n");
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "openai_chat" },
    claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_chat", api_key_env: "" } } });
  const response = await postJson(app.url, client === "chat" ? "/v1/chat/completions" : client === "responses" ? "/v1/responses" : "/anthropic/v1/messages",
    { model: "synthetic", stream: true, max_tokens: 128,
      ...(client === "responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }) });
  expect(response.status).toBe(200);
  const text = await response.text();
  if (client === "chat") expect(text).toContain('"completion_tokens":9');
  else {
    const events = sseDataFrames(text).map(data => JSON.parse(data));
    const usage = client === "responses" ? events.find(event => event.type === "response.completed").response.usage
      : events.find(event => event.type === "message_delta").usage;
    expect.soft(usage.output_tokens).toBe(9);
  }
  const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect.soft(entry).toMatchObject({ input_tokens: 10, output_tokens: 9, reasoning_tokens: 3, total_tokens: 19 });
  expect.soft(displayTotalTokens(entry)).toBe(19);
  const database = new DatabaseSync(resolveLogDatabasePath(app.config.getConfigPath()), { readOnly: true });
  try {
    expect.soft(database.prepare("SELECT output_tokens, total_tokens FROM request_logs WHERE request_id = ?").get(entry.request_id))
      .toMatchObject({ output_tokens: 9, total_tokens: 19 });
  } finally { database.close(); }
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  expect(stats.summary).toMatchObject({ input_tokens: 10, output_tokens: 9, total_tokens: 19 });
});
