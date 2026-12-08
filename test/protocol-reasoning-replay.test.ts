import { expect, it } from "vitest";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { anthropicRequestToResponses, openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const answer = { type: "message", id: "msg_answer", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "The answer.", annotations: [] }] };
const reasoning = { type: "reasoning", id: "rs_test", status: "completed", summary: [],
  content: [{ type: "reasoning_text", text: "Raw plan." }] };

async function convert(events: unknown[]) {
  const stream = createResponsesToAnthropicStream();
  stream.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  let output = "";
  for await (const chunk of stream) output += chunk;
  return sseDataFrames(output).map(frame => JSON.parse(frame));
}

it.each([false, true])("late buffered reasoning either preserves order or explicitly fails, encrypted=%s", async encrypted => {
  const finalReasoning = { ...reasoning, ...(encrypted ? { encrypted_content: "synthetic-opaque" } : {}) };
  const response = { status: "completed", output: [finalReasoning, answer] };
  const events = await convert([
    { type: "response.output_item.added", output_index: 0, item: { ...finalReasoning, status: "in_progress", content: [] } },
    { type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "Raw plan." },
    { type: "response.reasoning_text.done", output_index: 0, content_index: 0, text: "Raw plan." },
    { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "The answer." },
    { type: "response.output_item.done", output_index: 1, item: answer },
    { type: "response.completed", response }
  ]);
  const json = JSON.parse(openAiResponseToAnthropic(bytes(response), 200).toString());
  if (events.at(-1)?.type === "message_stop") {
    expect(events.filter(event => event.type === "content_block_start").map(event => event.content_block.type))
      .toEqual(json.content.map((block: { type: string }) => block.type));
  } else expect(events.at(-1)?.type).toBe("error");
});

it("canonical raw item completion preserves original reasoning-before-answer order", async () => {
  const events = await convert([
    { type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "Raw plan." },
    { type: "response.reasoning_text.done", output_index: 0, content_index: 0, text: "Raw plan." },
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "The answer." },
    { type: "response.completed", response: { status: "completed", output: [reasoning, answer] } }
  ]);
  expect(events.at(-1)?.type).toBe("message_stop");
  expect(events.filter(event => event.type === "content_block_start").map(event => event.content_block.type)).toEqual(["thinking", "text"]);
});

it.each(["response.reasoning_summary_text.delta", "response.reasoning.delta"])(
  "rejects a late summary block opened by %s", async type => {
    const events = await convert([
      { type: "response.output_item.done", output_index: 1, item: answer },
      { type, output_index: 0, summary_index: 0, delta: "Late summary." },
      { type: "response.completed", response: { status: "completed", output: [] } }
    ]);
    expect(events.at(-1)?.type).toBe("error");
    expect(events.filter(event => event.type === "content_block_start").map(event => event.content_block.type))
      .toEqual(["text"]);
  });

it("public display summary does not remove separately supplied raw reasoning from replay", () => {
  const source = { ...reasoning, summary: [{ type: "summary_text", text: "Public summary." }] };
  const translated = JSON.parse(openAiResponseToAnthropic(bytes({ status: "completed", output: [source, answer] }), 200).toString());
  expect(translated.content[0].thinking).toBe("Public summary.");
  const replay = JSON.parse(anthropicRequestToResponses(bytes({ model: "synthetic", max_tokens: 64,
    messages: [{ role: "assistant", content: translated.content }] })).toString());
  expect(replay.input[0]).toMatchObject({ summary: source.summary, content: source.content });
});

it.each([false, true])("HTTP two-turn replay retains summary and raw content together, stream=%s", async stream => {
  const source = { ...reasoning, summary: [{ type: "summary_text", text: "Public summary." }] };
  let requests = 0;
  let replay: Record<string, unknown> | undefined;
  const upstream = await startUpstream(async (req, res) => {
    const request = JSON.parse((await captureBody(req)).toString());
    if (requests++) {
      replay = request;
      writeJsonResponse(res, { status: "completed", output: [answer] });
    } else if (!stream) writeJsonResponse(res, { status: "completed", output: [source, answer] });
    else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = [
        { type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "Raw plan." },
        { type: "response.reasoning_text.done", output_index: 0, content_index: 0, text: "Raw plan." },
        { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "Public summary." },
        { type: "response.reasoning_summary_text.done", output_index: 0, summary_index: 0, text: "Public summary." },
        { type: "response.output_item.done", output_index: 0, item: source },
        { type: "response.output_item.done", output_index: 1, item: answer },
        { type: "response.completed", response: { status: "completed", output: [source, answer] } }
      ];
      res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    }
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: "", api_key: "synthetic"
  } } });
  const initial = [{ role: "user", content: "Hello" }];
  const first = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 64, stream, messages: initial });
  const text = await first.text();
  const content: Array<Record<string, unknown>> = stream ? [] : JSON.parse(text).content;
  if (stream) {
    const events = sseDataFrames(text).map(frame => JSON.parse(frame));
    expect(events.at(-1)?.type).toBe("message_stop");
    for (const event of events) {
      if (event.type === "content_block_start") content[event.index] = { ...event.content_block };
      if (event.delta?.type === "thinking_delta") content[event.index].thinking = String(content[event.index].thinking ?? "") + event.delta.thinking;
      if (event.delta?.type === "signature_delta") content[event.index].signature = event.delta.signature;
      if (event.delta?.type === "text_delta") content[event.index].text = String(content[event.index].text ?? "") + event.delta.text;
    }
  }
  expect(content[0].thinking).toBe("Public summary.");
  const second = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 64,
    messages: [...initial, { role: "assistant", content }, { role: "user", content: "Continue" }] });
  expect(second.status).toBe(200);
  await second.text();
  expect((replay?.input as Array<Record<string, unknown>>)?.find(item => item.type === "reasoning"))
    .toMatchObject({ summary: source.summary, content: source.content });
});

it("HTTP does not silently report success after reordering late raw reasoning behind the answer", async () => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([
      { type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "Raw plan." },
      { type: "response.reasoning_text.done", output_index: 0, content_index: 0, text: "Raw plan." },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "The answer." },
      { type: "response.output_item.done", output_index: 1, item: answer },
      { type: "response.completed", response: { status: "completed", output: [reasoning, answer] } }
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: "", api_key: "synthetic"
  } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 64, stream: true,
    messages: [{ role: "user", content: "Hello" }] });
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  const kinds = events.filter(event => event.type === "content_block_start").map(event => event.content_block.type);
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  if (events.at(-1)?.type === "message_stop") expect(kinds).toEqual(["thinking", "text"]);
  else {
    expect(events.at(-1)?.type).toBe("error");
    expect(log.error_summary).toBeTruthy();
  }
});
