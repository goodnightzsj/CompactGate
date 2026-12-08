import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { resolveLogDatabasePath } from "../src/server/logger.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { mergeUsage } from "../src/server/usage-merge.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { displayTotalTokens } from "../src/ui/logs/log-token-metrics.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const earlyUsage = { prompt_tokens: 10, candidate_tokens: 5, thinking_tokens: 2 };

it.each(["candidate_tokens", "candidatesTokenCount"])("uses the complete count beside a zero-filled %s alias", field => {
  const final = { prompt_tokens: 10, completion_tokens: 9, [field]: 0 };
  // Without a repeated thinking counter the complete frame itself unambiguously reports nine outputs.
  expect(normalizeUsageRecord(final)).toMatchObject({ outputTokens: 9, totalTokens: 19 });
  const actual = mergeUsage(normalizeUsageRecord(earlyUsage), normalizeUsageRecord(final));
  expect(actual).toMatchObject({ inputTokens: 10, outputTokens: 9, reasoningTokens: 2, totalTokens: 19 });
});

it.each(["chat", "responses", "anthropic"].flatMap(client => [
  { client, mode: "candidate padding after partial usage", early: true, padding: true, laterThinking: false },
  { client, mode: "omitted candidate control", early: true, padding: false, laterThinking: false },
  { client, mode: "single complete frame control", early: false, padding: true, laterThinking: false },
  ...(client === "responses" ? [
    { client, mode: "partial usage then padding then thinking", early: true, padding: true, laterThinking: true },
    { client, mode: "complete padding then thinking", early: false, padding: true, laterThinking: true },
    { client, mode: "omitted candidate then thinking control", early: true, padding: false, laterThinking: true }
  ] : [])
]))("keeps final wire and persisted counts aligned: $client, $mode", async ({ client, early, padding, laterThinking }) => {
  const frames = [
    ...(early ? [earlyUsage] : []),
    { prompt_tokens: 10, completion_tokens: 9, ...(padding ? { candidate_tokens: 0 } : {}) },
    ...(laterThinking ? [{ thinking_tokens: 3 }] : [])
  ];
  const wire = frames.map((usage, index) => `data: ${JSON.stringify({ id: "chat_output_padding", model: "synthetic",
    choices: [{ index: 0, delta: index === 0 ? { role: "assistant", content: "Synthetic answer" } : {},
      finish_reason: index === frames.length - 1 ? "stop" : null }], usage })}\n\n`).join("") + "data: [DONE]\n\n";
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire);
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "openai_chat" },
    claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_chat", api_key_env: "" } } });
  const response = await postJson(app.url, client === "chat" ? "/v1/chat/completions" : client === "responses"
    ? "/v1/responses" : "/anthropic/v1/messages", { model: "synthetic", stream: true, max_tokens: 128,
    ...(client === "responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }) });
  expect(response.status).toBe(200);
  const body = await response.text();
  if (client === "chat") expect(body).toBe(wire);
  else {
    const events = sseDataFrames(body).map(data => JSON.parse(data));
    const usage = client === "responses" ? events.find(event => event.type === "response.completed").response.usage
      : events.find(event => event.type === "message_delta").usage;
    expect.soft(usage.output_tokens).toBe(9);
  }
  const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect.soft(entry).toMatchObject({ input_tokens: 10, output_tokens: 9, total_tokens: 19 });
  expect.soft(displayTotalTokens(entry)).toBe(19);
  const db = new DatabaseSync(resolveLogDatabasePath(app.config.getConfigPath()), { readOnly: true });
  try {
    expect.soft(db.prepare("SELECT output_tokens, total_tokens FROM request_logs WHERE request_id = ?").get(entry.request_id))
      .toMatchObject({ output_tokens: 9, total_tokens: 19 });
  } finally { db.close(); }
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  expect.soft(stats.summary).toMatchObject({ input_tokens: 10, output_tokens: 9, total_tokens: 19 });
});

it.each(["candidate_tokens", "candidatesTokenCount"].flatMap(field =>
  [false, true].flatMap(early => [false, true].map(repeatThinking => ({ field, early, repeatThinking })))
))("keeps a complete count authoritative through later reasoning ($field, early=$early, repeatThinking=$repeatThinking)",
  ({ field, early, repeatThinking }) => {
    const complete = normalizeUsageRecord({ prompt_tokens: 10, completion_tokens: 9, [field]: 0,
      ...(repeatThinking ? { thinking_tokens: 2 } : {}) });
    expect(complete).toMatchObject({ outputTokens: 9, totalTokens: 19 });
    const usage = early ? mergeUsage(normalizeUsageRecord(earlyUsage), complete) : complete;
    expect(usage).toMatchObject({ outputTokens: 9, totalTokens: 19 });
    expect(mergeUsage(usage, normalizeUsageRecord({ thinking_tokens: 3 })))
      .toMatchObject({ outputTokens: 9, reasoningTokens: 3, totalTokens: 19 });
  });

