import { expect, it } from "vitest";
import { extractResponseUsage } from "../src/server/usage.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { mergeUsage } from "../src/server/usage-merge.js";
import { sumRoundUsage } from "../src/server/web-search-fallback.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const fields = ["candidatesTokenCount", "candidate_tokens"];
const cases = [
  { name: "candidate then thoughts", parts: [{ candidate: 5 }, { thoughtsTokenCount: 2 }], output: 7 },
  { name: "thoughts then candidate", parts: [{ thoughtsTokenCount: 2 }, { candidate: 5 }], output: 7 },
  { name: "candidate-only update", parts: [{ candidate: 5, thoughtsTokenCount: 2 }, { candidate: 6 }], output: 8 },
  { name: "thinking-only update", parts: [{ candidate: 5, thoughtsTokenCount: 2 }, { thoughtsTokenCount: 3 }], output: 8 }
];
const usageParts = (field: string, parts: object[]) => parts.map(part => {
  const { candidate, ...rest } = part as Record<string, number>;
  return { ...rest, ...(candidate === undefined ? {} : { [field]: candidate }) };
});
const wireFor = (parts: object[]) => [
  ...parts.map((usage, index) => ({
    id: "chat_sparse_candidates", object: "chat.completion.chunk", model: "synthetic",
    choices: [{ index: 0, delta: index === 0 ? { role: "assistant", content: "Synthetic answer" } : {},
      finish_reason: index === parts.length - 1 ? "stop" : null }],
    usage: { input_tokens: 10, ...usage }
  }))
].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";

it.each([
  { parts: [{ output_tokens: 9 }, { candidate_tokens: 5 }], output: 9 },
  { parts: [{ candidate_tokens: 5 }, { output_tokens: 9 }], output: 9 },
  { parts: [{ candidate_tokens: 5 }, { thinking_tokens: 0 }], output: 5 },
  { parts: [{ candidate_tokens: 0 }, { thinking_tokens: 2 }], output: 2 },
  { parts: [{ output_tokens: 0, candidate_tokens: 5 }], output: 0 },
  { parts: [{ candidate_tokens: 5 }, { output_tokens: 0 }], output: 5 },
  { parts: [{ candidate_tokens: 5, thinking_tokens: 2 }, { candidate_tokens: 0, thinking_tokens: 0 }], output: 7 },
  { parts: [{ candidate_tokens: 5, thinking_tokens: 2, total_tokens: 30 }, { candidate_tokens: 6 }], output: 8, total: 30 },
  { parts: [{ output_tokens: 9, candidate_tokens: 5 }, { thinking_tokens: 2 }], output: 7 }
])("preserves explicit counters and padding for $parts", ({ parts, output, total }) => {
  const actual = parts.map(part => normalizeUsageRecord({ input_tokens: 10, ...part })).reduce(mergeUsage);
  expect(actual).toMatchObject({ outputTokens: output, totalTokens: total ?? 10 + output });
});

it("does not reuse request-local candidate counters after summing search rounds", () => {
  const round = normalizeUsageRecord({ input_tokens: 10, candidate_tokens: 5, thinking_tokens: 2 });
  const summed = sumRoundUsage(round, round);
  expect(summed).toMatchObject({ inputTokens: 20, outputTokens: 14, totalTokens: 34 });
  expect(mergeUsage(summed, normalizeUsageRecord({ thinking_tokens: 4 })))
    .toMatchObject({ inputTokens: 20, outputTokens: 14, totalTokens: 34 });
});

it.each(fields.flatMap(field => cases.map(item => ({ field, ...item }))))(
  "retains candidate provenance across $name ($field)", ({ field, parts, output }) => {
    const actual = extractResponseUsage(Buffer.from(wireFor(usageParts(field, parts))), { "content-type": "text/event-stream" });
    const final = Object.assign({}, ...usageParts(field, parts));
    const control = normalizeUsageRecord({ input_tokens: 10, ...final });
    expect(control).toMatchObject({ inputTokens: 10, outputTokens: output, totalTokens: 10 + output });
    expect(actual).toMatchObject({ inputTokens: 10, outputTokens: output, totalTokens: 10 + output });
  });

it.each(fields.flatMap(field => ["chat", "responses", "anthropic"].map(client => ({ field, client })) ))(
  "matches the complete candidate counter in client wire, persisted logs and statistics ($field, $client)", async ({ field, client }) => {
    const wire = wireFor([{ [field]: 5 }, { thoughtsTokenCount: 2 }]);
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire);
    });
    const app = await startApp(upstream.url, undefined, {
      primary: { upstream_protocol: "openai_chat" },
      claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_chat", api_key_env: "" } }
    });
    const response = await postJson(app.url, client === "responses" ? "/v1/responses" :
      client === "chat" ? "/v1/chat/completions" : "/anthropic/v1/messages", {
      model: "synthetic", stream: true, max_tokens: 128,
      ...(client === "responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] })
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    if (client === "chat") expect(body).toBe(wire);
    else {
      const events = sseDataFrames(body).map(data => JSON.parse(data));
      if (client === "responses") expect.soft(events.at(-1).response.usage).toMatchObject({ output_tokens: 7, total_tokens: 17 });
      else expect.soft(events.find(event => event.type === "message_delta").usage).toMatchObject({ output_tokens: 7 });
    }
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect.soft(log).toMatchObject({ input_tokens: 10, output_tokens: 7, reasoning_tokens: 2, total_tokens: 17 });
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
    expect.soft(stats.summary).toMatchObject({ input_tokens: 10, output_tokens: 7, reasoning_tokens: 2, total_tokens: 17 });
  }
);

it.each(fields)("keeps complete cumulative candidate snapshots correct (%s)", field => {
  const wire = wireFor([{ [field]: 5, thoughtsTokenCount: 2 }, { [field]: 6, thoughtsTokenCount: 3 }]);
  expect(extractResponseUsage(Buffer.from(wire), { "content-type": "text/event-stream" })).toMatchObject({
    inputTokens: 10, outputTokens: 9, reasoningTokens: 3, totalTokens: 19
  });
});
