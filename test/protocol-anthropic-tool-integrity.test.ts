import { expect, it } from "vitest";
import { anthropicMessageToResponses, anthropicRequestToResponses, anthropicRequestToChat } from "../src/server/protocol-conversion.js";
import { createAnthropicToResponsesStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const tool = (input: unknown) => ({ type: "tool_use", id: "call_fixture", name: "echo", input });
const message = (input: unknown) => ({ id: "msg_fixture", type: "message", role: "assistant", model: "fixture",
  content: [tool(input)], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } });
const streamEvents = (input: unknown, delta: unknown, reason = "tool_use") => [
  { type: "message_start", message: { ...message(input), content: [], stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: tool(input) },
  ...(delta === undefined ? [] : [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: delta } }]),
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 1 } },
  { type: "message_stop" }
];

it.each([[], [1], true, 12, '{"value":1}'].map(input => ({ input })))("does not rewrite malformed Anthropic tool input $input to an empty object", ({ input }) => {
  const request = { model: "fixture", max_tokens: 32, messages: [{ role: "assistant", content: [tool(input)] }] };
  expect.soft(() => anthropicRequestToResponses(bytes(request))).toThrow();
  expect.soft(() => anthropicRequestToChat(bytes(request))).toThrow();
  expect.soft(() => anthropicMessageToResponses(bytes(message(input)), 200)).toThrow();
});

it.each([
  { input: [], delta: undefined },
  { input: {}, delta: '{"value":' },
  { input: {}, delta: '[1]' },
  { input: {}, delta: '42' },
  { input: {}, delta: true },
  { input: { query: "initial", scope: "keep" }, delta: '{"query":"replacement"}' }
])("does not finalize corrupt Anthropic streamed arguments as a completed tool: %j", async ({ input, delta }) => {
  const stream = createAnthropicToResponsesStream();
  stream.end(wire(streamEvents(input, delta)));
  let output = "";
  for await (const chunk of stream) output += chunk;
  const events = sseDataFrames(output).map(frame => JSON.parse(frame));
  expect(events.at(-1)?.type).toBe("response.failed");
  expect(events.some(event => event.type === "response.function_call_arguments.done")).toBe(false);
});

it.each([false, true])("does not report malformed upstream tools as HTTP success (stream=%s)", async stream => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire(streamEvents({}, '{"value":')));
    } else writeJsonResponse(res, message(["should not become an empty object"]));
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } });
  const response = await postJson(app.url, "/v1/responses", { model: "fixture", input: "Call echo", stream,
    tools: [{ type: "function", name: "echo", parameters: { type: "object" } }] });
  const text = await response.text();
  const result = stream ? sseDataFrames(text).map(frame => JSON.parse(frame)).at(-1) : JSON.parse(text);
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect.soft(stream ? result.type : result.status).not.toBe(stream ? "response.completed" : "completed");
  expect.soft(log.stream_outcome).not.toBe("success");
  expect.soft(log.error_summary).toBeTruthy();
});

it("keeps valid objects and explicit truncation usable", async () => {
  const result = JSON.parse(anthropicMessageToResponses(bytes(message({ value: 1 })), 200).toString());
  expect(result.output[0].arguments).toBe('{"value":1}');
  const stream = createAnthropicToResponsesStream();
  stream.end(wire(streamEvents({}, '{"value":', "max_tokens")));
  let output = "";
  for await (const chunk of stream) output += chunk;
  const events = sseDataFrames(output).map(frame => JSON.parse(frame));
  expect(events.at(-1)).toMatchObject({ type: "response.incomplete", response: { output: [{ arguments: '{"value":', status: "incomplete" }] } });
});

it.each([{ id: undefined }, { name: undefined }, { id: 42 }, { name: false }])(
  "rejects malformed tool identity in JSON and SSE: %j", async identity => {
    expect(() => anthropicMessageToResponses(bytes({ ...message({}), content: [{ ...tool({}), ...identity }] }), 200)).toThrow();
    const stream = createAnthropicToResponsesStream();
    stream.end(wire(streamEvents({}, undefined).map(event => event.type === "content_block_start"
      ? { ...event, content_block: { ...tool({}), ...identity } } : event)));
    let output = "";
    for await (const chunk of stream) output += chunk;
    const events = sseDataFrames(output).map(frame => JSON.parse(frame));
    expect(events.at(-1)?.type).toBe("response.failed");
    expect(events.some(event => event.type === "response.completed")).toBe(false);
  }
);

it.each([false, true])("reports missing upstream tool names through HTTP and logs (stream=%s)", async stream => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire(streamEvents({}, undefined).map(event => event.type === "content_block_start"
        ? { ...event, content_block: { ...tool({}), name: undefined } } : event)));
    } else writeJsonResponse(res, { ...message({}), content: [{ ...tool({}), name: undefined }] });
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } });
  const response = await postJson(app.url, "/v1/responses", { model: "fixture", input: "Call echo", stream });
  const text = await response.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  if (stream) expect(sseDataFrames(text).map(frame => JSON.parse(frame)).at(-1)?.type).toBe("response.failed");
  else expect(JSON.parse(text).error).toBeTruthy();
  expect(log.error_summary).toBeTruthy();
});
