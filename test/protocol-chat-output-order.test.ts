import { once } from "node:events";
import { expect, it } from "vitest";
import { createChatToAnthropicResponseTransform, createChatToResponsesStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const chatEvent = (delta: unknown, finish_reason: string | null = null) => ({ id: "chat_synthetic", model: "synthetic",
  choices: [{ index: 0, delta, finish_reason }] });
const call = (index: number, name: string, args: string) => ({ index, id: `call_${index}`, type: "function",
  function: { name, arguments: args } });

function mixedChat(delayedArguments: boolean, parallel: boolean) {
  return wire([
    chatEvent({ tool_calls: [call(0, "first", delayedArguments ? "" : "{}")] }),
    chatEvent(parallel ? { tool_calls: [call(1, "second", "{}")] } : { content: "I will call the tool." }),
    ...(delayedArguments ? [chatEvent({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] })] : []),
    chatEvent({}, "tool_calls")
  ]) + "data: [DONE]\n\n";
}

async function readStream(stream: NodeJS.ReadWriteStream, source: string) {
  stream.end(source);
  let output = "";
  for await (const chunk of stream as AsyncIterable<Buffer>) output += chunk;
  return sseDataFrames(output).map(frame => JSON.parse(frame));
}

it.each([false, true].flatMap(parallel => [false, true].map(delayedArguments => ({ parallel, delayedArguments }))))(
  "delivers both blocks in source order: parallel=$parallel delayed=$delayedArguments", async ({ parallel, delayedArguments }) => {
    const transform = createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" });
    const events = await readStream(transform.stream, mixedChat(delayedArguments, parallel));
    expect(events.at(-1)).toMatchObject({ type: "message_stop" });
    const starts = events.filter(event => event.type === "content_block_start").map(event => event.content_block);
    expect(starts).toEqual([{ type: "tool_use", id: "call_0", name: "first", input: {} }, parallel
      ? { type: "tool_use", id: "call_1", name: "second", input: {} } : { type: "text", text: "" }]);
    expect(events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join(""))
      .toBe(parallel ? "{}{}" : "{}");
  }
);

it.each([false, true].flatMap(parallel => [false, true].map(stream => ({ parallel, stream }))))(
  "accepts Chat interleaving over HTTP: stream=$stream parallel=$parallel", async ({ stream, parallel }) => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(mixedChat(true, parallel));
    } else writeJsonResponse(res, { id: "chat_synthetic", model: "synthetic", choices: [{ index: 0, finish_reason: "tool_calls",
      message: { role: "assistant", content: parallel ? null : "I will call the tool.", tool_calls: [
        { id: "call_0", type: "function", function: { name: "first", arguments: "{}" } },
        ...(parallel ? [{ id: "call_1", type: "function", function: { name: "second", arguments: "{}" } }] : [])
      ] } }] });
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_chat", api_key: "synthetic", api_key_env: ""
  } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 64, stream,
    messages: [{ role: "user", content: parallel ? "Call first and second" : "Explain and call first" }],
    tools: (parallel ? ["first", "second"] : ["first"]).map(name => ({ name, input_schema: { type: "object", properties: {} } })) });
  const body = await response.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(response.status).toBe(200);
  if (stream) expect(sseDataFrames(body).map(frame => JSON.parse(frame)).at(-1)).toMatchObject({ type: "message_stop" });
  else expect(JSON.parse(body)).toMatchObject({ type: "message", stop_reason: "tool_use" });
  expect(log.error_summary).toBeNull();
});

it("publishes contiguous Responses indexes and sequence numbers despite late tool parameters", async () => {
  const events = await readStream(createChatToResponsesStream(), mixedChat(true, false));
  expect(events.filter(event => event.type === "response.output_item.added").map(event => event.output_index)).toEqual([0, 1]);
  expect(events.map(event => event.sequence_number)).toEqual(events.map((_event, index) => index));
});

it.each([false, true])("waits for a late identity and complete name before releasing later blocks (messages=%s)", async messages => {
  const stream = messages ? createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream
    : createChatToResponsesStream();
  let received = "";
  stream.on("data", chunk => { received += chunk; });
  const ended = once(stream, "end");
  stream.write(wire([
    chatEvent({ tool_calls: [{ index: 0, function: { name: "get_", arguments: "" } }] }),
    chatEvent({ tool_calls: [call(1, "second", "{}"), call(2, "third", "{}")] }),
    chatEvent({ content: "later text" })
  ]));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(received).not.toContain("second");
  expect(received).not.toContain("later text");
  stream.end(wire([chatEvent({ tool_calls: [{ index: 0, id: "call_0", function: { name: "weather", arguments: "{}" } }] }),
    chatEvent({}, "tool_calls")]) + "data: [DONE]\n\n");
  await ended;
  const events = sseDataFrames(received).map(frame => JSON.parse(frame));
  const items = events.flatMap(event => messages ? event.type === "content_block_start" ? [event.content_block] : []
    : event.type === "response.output_item.added" ? [event.item] : []);
  expect(items.map(item => item.name ?? item.type)).toEqual(["get_weather", "second", "third", messages ? "text" : "message"]);
  expect(events.at(-1).type).toBe(messages ? "message_stop" : "response.completed");
});

it.each(["stop", "length", "content_filter"])("releases a no-argument tool before buffered text at terminal %s", async reason => {
  const events = await readStream(createChatToResponsesStream(), wire([
    chatEvent({ tool_calls: [call(0, "first", "")] }), chatEvent({ content: "later" }), chatEvent({}, reason)
  ]) + "data: [DONE]\n\n");
  expect(events.filter(event => event.type === "response.output_item.added").map(event => event.output_index)).toEqual([0, 1]);
  expect(events.at(-1).type).toBe(reason === "stop" ? "response.completed" : "response.incomplete");
  expect(events.at(-1).response.output[0]).toMatchObject({ type: "function_call", arguments: "" });
});

it.each(["error", "disconnect"])("does not release blocked output as success after %s", async failure => {
  const events = await readStream(createChatToResponsesStream(), wire([
    chatEvent({ tool_calls: [call(0, "first", "")] }), chatEvent({ content: "blocked" }),
    ...(failure === "error" ? [{ error: { message: "synthetic failure" } }] : [])
  ]));
  expect(events.at(-1).type).toBe("response.failed");
  expect(events.some(event => event.type === "response.output_item.added")).toBe(false);
});

it("rejects a missing tool identity even if later output is ready", async () => {
  await expect(readStream(createChatToResponsesStream(), wire([
    chatEvent({ tool_calls: [{ index: 0, function: { name: "first", arguments: "{}" } }] }),
    chatEvent({ content: "later" }), chatEvent({}, "tool_calls")
  ]))).rejects.toThrow("missing an id or function name");
});

it.each([42, false, [], {}].flatMap(args => [false, true].map(messages => ({ args, messages }))))(
  "rejects non-text streamed tool arguments (messages=$messages, args=$args)", async ({ args, messages }) => {
    const stream = messages ? createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream
      : createChatToResponsesStream();
    const events = await readStream(stream, wire([
      chatEvent({ tool_calls: [{ ...call(0, "echo", ""), function: { name: "echo", arguments: args } }] }),
      chatEvent({}, "tool_calls")
    ]) + "data: [DONE]\n\n");
    expect(events.at(-1)?.type).toBe(messages ? "error" : "response.failed");
    expect(events.some(event => event.type === "message_stop" || event.type === "response.completed")).toBe(false);
  }
);

it.each([false, true])("records invalid Chat streamed arguments as failure (messages=%s)", async messages => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire([chatEvent({ tool_calls: [{ ...call(0, "echo", ""), function: { name: "echo", arguments: 42 } }] }),
      chatEvent({}, "tool_calls")]) + "data: [DONE]\n\n");
  });
  const route = { base_url: upstream.url, upstream_protocol: "openai_chat" as const, api_key: "synthetic", api_key_env: "" };
  const app = await startApp(undefined, undefined, { primary: route, claude: { primary: route } });
  const response = await postJson(app.url, messages ? "/anthropic/v1/messages" : "/v1/responses", {
    model: "synthetic", stream: true, ...(messages ? { max_tokens: 32, messages: [{ role: "user", content: "Call echo" }] } : { input: "Call echo" })
  });
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  expect(events.at(-1)?.type).toBe(messages ? "error" : "response.failed");
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log.error_summary).toBeTruthy();
  expect(log.stream_outcome).not.toBe("success");
});
