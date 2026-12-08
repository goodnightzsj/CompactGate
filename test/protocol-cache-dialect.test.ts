import { expect, it } from "vitest";
import { openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each([false, true].flatMap(stream => [false, true].flatMap(translated => [false, true].map(additive => ({
  stream, translated, additive
})))))("preserves cache accounting through HTTP stream=$stream translated=$translated additive=$additive", async ({ stream, translated, additive }) => {
  const initial = { input_tokens: 100, output_tokens: 0,
    ...(additive ? { cache_read_input_tokens: 20, cache_creation_input_tokens: 40 }
      : { input_tokens_details: { cached_tokens: 20, cache_write_tokens: 40 } }) };
  const final = { id: "resp_synthetic", status: "completed", model: "synthetic", output: [],
    usage: stream ? { output_tokens: 10 } : { ...initial, output_tokens: 10 } };
  const wire = stream ? [
    { type: "response.created", response: { id: final.id, status: "in_progress", model: final.model, output: [], usage: initial } },
    { type: "response.completed", response: final }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") : JSON.stringify(final);
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
    res.end(wire);
  });
  const app = await startApp(upstream.url, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: ""
  } } });
  const response = await postJson(app.url, translated ? "/anthropic/v1/messages" : "/v1/responses", {
    model: "synthetic", stream, ...(translated ? { max_tokens: 32, messages: [{ role: "user", content: "hello" }] } : { input: "hello" })
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(res => res.json());
  if (translated) {
    const usage = stream ? sseDataFrames(body).map(frame => JSON.parse(frame)).find(event => event.type === "message_delta")?.usage : JSON.parse(body).usage;
    expect.soft(usage).toMatchObject({ input_tokens: additive ? 100 : 40, output_tokens: 10,
      cache_read_input_tokens: 20, cache_creation_input_tokens: 40 });
    expect.soft(log).toMatchObject({ input_tokens: additive ? 100 : 40, cache_read_input_tokens: 20,
      cache_creation_input_tokens: 40, additive_cached_input_tokens: true });
  } else expect(body).toBe(wire);
  expect.soft(log).toMatchObject({ total_tokens: additive ? 170 : 110, stream_outcome: "success" });
  expect.soft(stats.summary).toMatchObject({ input_tokens: additive ? 160 : 100, output_tokens: 10,
    cache_read_tokens: 20, total_tokens: additive ? 170 : 110 });
});

const partialCases = [
  { name: "read only", source: { cache_read_input_tokens: 6 }, expected: { cache_read_input_tokens: 6 } },
  { name: "write only", source: { cache_creation_input_tokens: 2 }, expected: { cache_creation_input_tokens: 2 } },
  { name: "unknown read split", source: { cached_input_tokens: 8, cache_creation_input_tokens: 2 },
    expected: { cached_input_tokens: 8, cache_creation_input_tokens: 2 } },
  { name: "unknown write split", source: { cached_input_tokens: 8, cache_read_input_tokens: 2 },
    expected: { cached_input_tokens: 8, cache_read_input_tokens: 2 } },
  { name: "zero counters", source: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    expected: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  { name: "TTL aliases", source: { cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral5mInputTokens: 2,
    ephemeral_1h_input_tokens: 6 } }, expected: { cache_creation_input_tokens: 8 } }
];

for (const stream of [false, true]) it.each(partialCases)(`preserves partial cache knowledge stream=${stream}: $name`, async ({ source, expected }) => {
  const usage = { input_tokens: 4, output_tokens: 3, ...source };
  const response = { status: "completed", output: [], usage };
  let converted: unknown;
  if (stream) {
    const transform = createResponsesToAnthropicStream();
    transform.end([
      { type: "response.created", response: { usage } },
      { type: "response.completed", response: { ...response, usage: { output_tokens: 0 } } }
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    let text = "";
    for await (const chunk of transform) text += chunk.toString();
    converted = sseDataFrames(text).map(frame => JSON.parse(frame)).find(event => event.type === "message_delta").usage;
  } else converted = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify(response)), 200).toString()).usage;
  expect(converted).toEqual({ input_tokens: 4, output_tokens: 3, ...expected });
});
