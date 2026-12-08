import { Readable } from "node:stream";
import { expect, it } from "vitest";
import {
  anthropicRequestToChat, anthropicRequestToResponses, responsesRequestToAnthropic, responsesRequestToChat,
  anthropicMessageToResponses, chatCompletionToAnthropic, chatCompletionToResponses, openAiResponseToAnthropic,
  parseToolArguments
} from "../src/server/protocol-conversion.js";
import {
  createAnthropicToResponsesStream, createChatToAnthropicResponseTransform, createResponsesToAnthropicStream
} from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const unsafe = "9007199254740993";
const safe = "42";
const input = (n: string) => `{"id":${n}}`;
const schema = (n: string) => `{"type":"object","properties":{"id":{"type":"integer","enum":[${n}]}}}`;
const tool = (n: string) => ({ type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: input(n) });
const responsesJson = (n: string) => JSON.stringify({ id: "resp", object: "response", status: "completed", model: "fixture", output: [tool(n)] });
const messagesJson = (n: string) => `{"id":"msg","type":"message","role":"assistant","model":"fixture","content":[{"type":"tool_use","id":"call","name":"lookup","input":${input(n)}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1}}`;
const chatJson = (n: string) => JSON.stringify({ id: "chat", model: "fixture", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null,
  tool_calls: [{ id: "call", type: "function", function: { name: "lookup", arguments: input(n) } }] } }] });
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;

const requests = [
  { name: "Messages -> Responses", convert: anthropicRequestToResponses, messages: true },
  { name: "Messages -> Chat", convert: anthropicRequestToChat, messages: true },
  { name: "Responses -> Messages", convert: responsesRequestToAnthropic, messages: false },
  { name: "Responses -> Chat", convert: responsesRequestToChat, messages: false }
];

it.each(requests)("preserves deeply nested schemas on $name", ({ convert, messages }) => {
  const nested = '{"nested":'.repeat(3000) + unsafe + "}".repeat(3000);
  const body = messages
    ? `{"model":"fixture","max_tokens":64,"messages":[{"role":"user","content":"hello"}],"tools":[{"name":"lookup","input_schema":${nested}}]}`
    : `{"model":"fixture","input":"hello","tools":[{"type":"function","name":"lookup","parameters":${nested}}]}`;
  expect(convert(Buffer.from(body)).toString()).toContain(nested);
});

it("preserves deeply nested opaque tool input", () => {
  const nested = '{"nested":'.repeat(3000) + unsafe + "}".repeat(3000);
  expect(JSON.stringify(parseToolArguments(nested, 502, "invalid"))).toBe(nested);
  expect(anthropicMessageToResponses(Buffer.from(messagesJson(safe).replace(input(safe), nested)), 200).toString())
    .toContain(JSON.stringify(nested));
});

it.each(requests)("preserves numeric tool schema on $name", ({ convert, messages }) => {
  const request = (n: string) => messages
    ? `{"model":"fixture","max_tokens":64,"messages":[{"role":"user","content":"lookup"}],"tools":[{"name":"lookup","input_schema":${schema(n)}}]}`
    : `{"model":"fixture","input":"lookup","tools":[{"type":"function","name":"lookup","parameters":${schema(n)}}]}`;
  expect(convert(Buffer.from(request(safe))).toString()).toContain(`"enum":[${safe}]`);
  expect(convert(Buffer.from(request(unsafe))).toString()).toContain(`"enum":[${unsafe}]`);
});

const exactValues = '[9007199254740993,0.1234567890123456789,1e400,1e-400,-0,42,"9007199254740993"]';
const exactSchema = `{"type":"object","properties":{"index":{"enum":${exactValues}}}}`;
it.each(requests)("preserves nested schema values but keeps limits numeric on $name", ({ convert, messages }) => {
  const body = messages
    ? `{"model":"fixture","max_tokens":4096,"thinking":{"type":"enabled","budget_tokens":2048},"messages":[{"role":"user","content":"hello"}],"output_config":{"format":{"type":"json_schema","schema":${exactSchema}}}}`
    : `{"model":"fixture","max_output_tokens":4096,"input":"hello","text":{"format":{"type":"json_schema","name":"answer","schema":${exactSchema}}}}`;
  const wire = convert(Buffer.from(body)).toString();
  expect(wire).toContain(exactValues);
  const result = JSON.parse(wire);
  expect(result.max_tokens ?? result.max_output_tokens ?? result.max_completion_tokens).toBe(4096);
});

it.each([responsesRequestToAnthropic, responsesRequestToChat])("preserves additional_tools schema when promoted to the tools list", convert => {
  const wire = convert(Buffer.from(`{"model":"fixture","input":[{"type":"additional_tools","tools":[{"type":"function","name":"lookup","parameters":${exactSchema}}]},{"role":"user","content":"hello"}]}`)).toString();
  expect(wire).toContain(exactValues);
  expect(JSON.parse(wire).tools).toHaveLength(1);
});

it("preserves arbitrary keys inside tool arguments, including control-like names", () => {
  const source = `{"usage":{"index":${exactValues}},"max_tokens":9007199254740993,"__proto__":{"id":9007199254740993}}`;
  expect(JSON.stringify(parseToolArguments(source, 502, "invalid"))).toBe(source);
});

it.each(["42", "1e400", "null", "[]", "false", '"text"'])("keeps non-object tool arguments invalid: %s", source => {
  expect(() => parseToolArguments(source, 502, "invalid", "not an object")).toThrow("not an object");
  const message = messagesJson(safe).replace(input(safe), source);
  expect(() => anthropicMessageToResponses(Buffer.from(message), 200)).toThrow();
});

it.each(["42", "1e400", "null", "[]"])("keeps non-object Messages schema invalid: %s", source => {
  const body = Buffer.from(`{"model":"fixture","messages":[{"role":"user","content":"hello"}],"tools":[{"name":"lookup","input_schema":${source}}]}`);
  expect(() => anthropicRequestToResponses(body)).toThrow();
});

it.each(["0", "-1", "1.5", '"64"', "1e400"])("still validates output token limits: %s", limit => {
  const body = Buffer.from(`{"model":"fixture","max_output_tokens":${limit},"input":"hello","tools":[{"type":"function","name":"lookup","parameters":${exactSchema}}]}`);
  expect(() => responsesRequestToAnthropic(body)).toThrow("positive integer");
});

it.each(requests)("preserves historical numeric arguments on $name", ({ convert, messages }) => {
  const request = (n: string) => messages
    ? `{"model":"fixture","max_tokens":64,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"call","name":"lookup","input":${input(n)}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"call","content":"found"}]}]}`
    : JSON.stringify({ model: "fixture", input: [tool(n), { type: "function_call_output", call_id: "call", output: "found" }] });
  expect(convert(Buffer.from(request(safe))).toString()).toContain(safe);
  expect(convert(Buffer.from(request(unsafe))).toString()).toContain(unsafe);
});

it.each([
  { name: "Messages -> Responses", source: messagesJson, convert: anthropicMessageToResponses },
  { name: "Responses -> Messages", source: responsesJson, convert: openAiResponseToAnthropic },
  { name: "Chat -> Messages", source: chatJson, convert: chatCompletionToAnthropic },
  { name: "Chat -> Responses (string control)", source: chatJson, convert: chatCompletionToResponses }
])("preserves JSON tool arguments on $name", ({ source, convert }) => {
  expect(convert(Buffer.from(source(safe)), 200).toString()).toContain(safe);
  expect(convert(Buffer.from(source(unsafe)), 200).toString()).toContain(unsafe);
});

async function collect(stream: NodeJS.ReadWriteStream, source: string) {
  Readable.from([Buffer.from(source)]).pipe(stream);
  let result = "";
  for await (const chunk of stream as AsyncIterable<Buffer>) result += chunk;
  return sseDataFrames(result).map(data => JSON.parse(data));
}

it.each([false, true].flatMap(partial => [false, true].map(named => ({ partial, named }))))(
  "preserves Messages SSE input, partial_json=$partial named=$named", async ({ partial, named }) => {
  const start = `${named ? "event: content_block_start\n" : ""}data: {${named ? "" : '"type":"content_block_start",'}"index":0,"content_block":{"type":"tool_use","id":"call","name":"lookup","input":${partial ? "{}" : input(unsafe)}}}\n\n`;
  const events = await collect(createAnthropicToResponsesStream(), [
    frame({ type: "message_start", message: { id: "msg", type: "message", role: "assistant", model: "fixture", content: [] } }), start,
    ...(partial ? [frame({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: input(unsafe) } })] : []),
    frame({ type: "content_block_stop", index: 0 }), frame({ type: "message_delta", delta: { stop_reason: "tool_use" } }), frame({ type: "message_stop" })
  ].join(""));
  expect(events.at(-1).type).toBe("response.completed");
  expect(events.at(-1).response.output[0].arguments).toBe(input(unsafe));
});

it.each(["Responses", "Chat"])("preserves %s SSE argument strings", async source => {
  const body = source === "Responses"
    ? frame({ type: "response.completed", response: JSON.parse(responsesJson(unsafe)) })
    : frame({ id: "chat", model: "fixture", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "lookup", arguments: input(unsafe) } }] }, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n";
  const stream = source === "Responses" ? createResponsesToAnthropicStream()
    : createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream;
  const events = await collect(stream, body);
  expect(events.at(-1).type).toBe("message_stop");
  expect(events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join("")).toBe(input(unsafe));
});

it.each([false, true])("reconciles Responses argument object snapshots with the final item, named=%s", async named => {
  const args = '{"id":9007199254740993}';
  const call = `{"type":"function_call","id":"fc","call_id":"call","name":"lookup","arguments":${args}}`;
  const added = frame({ type: "response.output_item.added", output_index: 0,
    item: { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "" } });
  const done = `${named ? "event: response.function_call_arguments.done\n" : ""}data: {${named ? "" : '"type":"response.function_call_arguments.done",'}"output_index":0,"item_id":"fc","arguments":${args}}\n\n`;
  const terminal = `data: {"type":"response.completed","response":{"status":"completed","output":[${call}]}}\n\n`;
  const events = await collect(createResponsesToAnthropicStream(), added + done + terminal);
  expect(events.at(-1).type).toBe("message_stop");
  expect(events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join("")).toBe(args);
});

it.each(["1", "1.0", "2"])("reconciles deeply nested streamed argument snapshots ending in %s", async leaf => {
  const nested = (value: string) => '{"nested":'.repeat(3000) + value + "}".repeat(3000);
  const args = nested("1");
  const events = await collect(createResponsesToAnthropicStream(),
    frame({ type: "response.output_item.added", output_index: 0,
      item: { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "" } }) +
    frame({ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc", delta: args }) +
    `data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","id":"fc","call_id":"call","name":"lookup","arguments":${nested(leaf)}}]}}\n\n`);
  expect(events.at(-1).type).toBe(leaf === "2" ? "error" : "message_stop");
  expect(events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join(""))
    .toBe(args);
});

it.each([
  { delta: "1", snapshot: "1.0", same: true },
  { delta: "1000", snapshot: "1e3", same: true },
  { delta: "9007199254740993", snapshot: "9007199254740993.0", same: true },
  { delta: "9007199254740993", snapshot: "9007199254740992", same: false },
  { delta: "1e400", snapshot: "2e400", same: false },
  { delta: "1", snapshot: '"1"', same: false }
])("compares object snapshot numbers exactly: $delta -> $snapshot", async ({ delta, snapshot, same }) => {
  const args = `{"id":${delta}}`;
  const events = await collect(createResponsesToAnthropicStream(),
    frame({ type: "response.output_item.added", output_index: 0,
      item: { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "" } }) +
    frame({ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc", delta: args }) +
    `data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","id":"fc","call_id":"call","name":"lookup","arguments":{"id":${snapshot}}}]}}\n\n`);
  expect(events.at(-1).type).toBe(same ? "message_stop" : "error");
  expect(events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join("")).toBe(args);
});

it.each([false, true])("HTTP Messages tool output preserves numeric lexeme, crossProtocol=%s", async crossProtocol => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(crossProtocol ? responsesJson(unsafe) : messagesJson(unsafe));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url, api_key: "synthetic", api_key_env: "",
    upstream_protocol: crossProtocol ? "openai_responses" : "anthropic_messages" } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "fixture", max_tokens: 64,
    messages: [{ role: "user", content: "lookup" }], tools: [{ name: "lookup", input_schema: { type: "object", properties: { id: { type: "integer" } } } }] });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(`"id":${unsafe}`);
});

it.each([false, true])("HTTP Messages tool schema preserves numeric lexeme, crossProtocol=%s", async crossProtocol => {
  let captured = "";
  const upstream = await startUpstream(async (req, res) => {
    captured = (await captureBody(req)).toString();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(crossProtocol ? responsesJson(safe) : messagesJson(safe));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url, api_key: "synthetic", api_key_env: "",
    upstream_protocol: crossProtocol ? "openai_responses" : "anthropic_messages" } } });
  const response = await fetch(`${app.url}/anthropic/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: `{"model":"fixture","max_tokens":64,"messages":[{"role":"user","content":"lookup"}],"tools":[{"name":"lookup","input_schema":${schema(unsafe)}}]}` });
  await response.text();
  expect(response.status).toBe(200);
  expect(captured).toContain(`"enum":[${unsafe}]`);
});
