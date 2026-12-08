import { expect, it } from "vitest";
import { anthropicRequestToResponses, openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const answer = { type: "message", id: "msg_answer", role: "assistant", status: "completed", content: [{ type: "output_text", text: "The answer.", annotations: [] }] };
function fixture(summary: boolean, parts = ["Raw reasoning."]) {
  const reasoning = { id: "rs_fixture", type: "reasoning", status: "completed", summary: summary ? [{ type: "summary_text", text: parts.join("") }] : [],
    ...(summary ? {} : { content: parts.map(text => ({ type: "reasoning_text", text })) }) };
  const response = { id: "resp_fixture", model: "synthetic", status: "completed", output: [reasoning, answer] };
  const events = [
    { type: "response.created", response: { ...response, output: [], status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...reasoning, status: "in_progress", content: [], summary: [] } },
    ...parts.flatMap((part, index) => [
      { type: summary ? "response.reasoning_summary_text.delta" : "response.reasoning_text.delta", item_id: "rs_fixture", output_index: 0,
        ...(summary ? { summary_index: index } : { content_index: index }), delta: part },
      { type: summary ? "response.reasoning_summary_text.done" : "response.reasoning_text.done", item_id: "rs_fixture", output_index: 0,
        ...(summary ? { summary_index: index } : { content_index: index }), text: part }
    ]),
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    { type: "response.output_item.done", output_index: 1, item: answer },
    { type: "response.completed", response }
  ];
  return { response, events, reasoning };
}

it.each([true, false])("accepts completed official reasoning %s without losing the answer", async summary => {
  const stream = createResponsesToAnthropicStream();
  stream.end(wire(fixture(summary).events));
  let output = "";
  for await (const chunk of stream) output += chunk;
  const events = sseDataFrames(output).map(frame => JSON.parse(frame));
  expect.soft(events.at(-1)?.type).toBe("message_stop");
  expect.soft(events.filter(event => event.delta?.type === "text_delta").map(event => event.delta.text).join("")).toBe("The answer.");
});

it.each([false, true])("keeps raw content, summary selection and replay consistent, both=%s", async both => {
  const { response, events: source, reasoning } = fixture(false, ["First.", "Second."]);
  if (both) reasoning.summary = [{ type: "summary_text", text: "Public summary." }];
  const stream = createResponsesToAnthropicStream();
  stream.end(wire(source));
  let output = "";
  for await (const chunk of stream) output += chunk;
  const events = sseDataFrames(output).map(frame => JSON.parse(frame));
  const json = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify(response)), 200).toString());
  const thinking = events.filter(event => event.delta?.type === "thinking_delta").map(event => event.delta.thinking).join("");
  expect(thinking).toBe(both ? "Public summary." : "First.Second.");
  expect(thinking).toBe(json.content[0].thinking);
  expect(events.filter(event => event.delta?.type === "signature_delta").map(event => event.delta.signature)).toEqual([json.content[0].signature]);
  const replay = JSON.parse(anthropicRequestToResponses(Buffer.from(JSON.stringify({ model: "synthetic", max_tokens: 32,
    messages: [{ role: "assistant", content: json.content }] }))).toString());
  expect(replay.input[0]).toMatchObject(both ? { summary: reasoning.summary } : { summary: [], content: reasoning.content });
});

it("rejects changed raw snapshots without delivering a successful terminal", async () => {
  const { events } = fixture(false);
  events.splice(3, 0, { type: "response.reasoning_text.done", output_index: 0, content_index: 0, text: "Changed." } as typeof events[number]);
  const stream = createResponsesToAnthropicStream();
  stream.end(wire(events));
  let output = "";
  for await (const chunk of stream) output += chunk;
  expect(sseDataFrames(output).map(frame => JSON.parse(frame)).at(-1).type).toBe("error");
});

it.each([false, true])("delivers the answer over HTTP with raw reasoning (stream=%s)", async stream => {
  const { response: finalResponse, events: sourceEvents } = fixture(false, ["First raw part.", "Second raw part."]);
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire(sourceEvents));
    } else writeJsonResponse(res, finalResponse);
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: "", api_key: "synthetic"
  } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", stream, max_tokens: 32,
    messages: [{ role: "user", content: "Hello" }] });
  const text = await response.text();
  const events = stream ? sseDataFrames(text).map(frame => JSON.parse(frame)) : [];
  const answerText = stream ? events.filter(event => event.delta?.type === "text_delta").map(event => event.delta.text).join("")
    : JSON.parse(text).content.filter((part: { type: string }) => part.type === "text").map((part: { text: string }) => part.text).join("");
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect.soft(answerText).toBe("The answer.");
  if (stream) expect.soft(events.at(-1)?.type).toBe("message_stop");
  expect.soft(log.error_summary).toBeNull();
});
