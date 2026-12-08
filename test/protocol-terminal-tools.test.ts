import { expect, it } from "vitest";
import { createAnthropicToResponsesStream, createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
async function convert(events: unknown[], anthropic = false) {
  const stream = anthropic ? createAnthropicToResponsesStream() : createResponsesToAnthropicStream();
  stream.end(wire(events));
  let output = "";
  for await (const data of stream) output += data;
  return sseDataFrames(output).map(frame => JSON.parse(frame));
}

for (const type of ["function_call", "custom_tool_call"]) for (const source of ["added", "delta"]) it.each(["", "complete"])(
  `finishes buffered ${type} input from ${source} when terminal output is omitted: %s`, async content => {
    const custom = type === "custom_tool_call";
    const input = content ? custom ? "meaningful command" : '{"value":1}' : "";
    const field = custom ? "input" : "arguments";
    const event = custom ? "custom_tool_call_input" : "function_call_arguments";
    const events = await convert([
      { type: "response.output_item.added", output_index: 0, item: { type, call_id: "c", name: "echo", [field]: source === "added" ? input : "" } },
      ...(source === "delta" ? [{ type: `response.${event}.delta`, output_index: 0, delta: input }] : []),
      { type: "response.completed", response: { status: "completed" } }
    ]);
    expect(events.at(-1)?.type).toBe("message_stop");
    const actual = events.filter(e => e.delta?.type === "input_json_delta").map(e => e.delta.partial_json).join("");
    expect(JSON.parse(actual || "{}")).toEqual(custom ? { input } : JSON.parse(input || "{}"));
    expect(events.filter(e => e.type === "content_block_stop")).toHaveLength(1);
  });

it.each(["arguments", "identity"])("rejects pending tools with incomplete %s at the terminal", async missing => {
  const events = await convert([
    ...(missing === "identity" ? [] : [{ type: "response.output_item.added", output_index: 0,
      item: { type: "function_call", call_id: "c", name: "echo", arguments: "" } }]),
    { type: "response.function_call_arguments.delta", output_index: 0, delta: missing === "arguments" ? '{"value":' : "{}" },
    { type: "response.completed", response: { status: "completed" } }
  ]);
  expect(events.at(-1)?.type).toBe("error");
  expect(events.some(e => e.type === "message_stop")).toBe(false);
});

const anthropicEvents = (closed: boolean) => [
  { type: "message_start", message: { id: "msg_fixture", model: "synthetic", usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "echo", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"value":1}' } },
  ...(closed ? [{ type: "content_block_stop", index: 0 }] : []),
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
  { type: "message_stop" }
];

for (const custom of [false, true]) for (const ended of [false, true]) it.each([false, true])(
  `reconciles late added input snapshots (custom=${custom}, ended=${ended}, finalOutput=%s)`, async finalOutput => {
    const input = custom ? "command" : '{"value":1}';
    const field = custom ? "input" : "arguments";
    const type = custom ? "custom_tool_call" : "function_call";
    const prefix = custom ? "custom_tool_call_input" : "function_call_arguments";
    const item = { type, call_id: "c", name: "echo", [field]: input };
    const events = await convert([
      { type: `response.${prefix}.${ended ? "done" : "delta"}`, output_index: 0, [ended ? field : "delta"]: input },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.completed", response: { status: "completed", ...(finalOutput ? { output: [item] } : {}) } }
    ]);
    expect(events.at(-1)?.type).toBe("message_stop");
    const actual = events.filter(e => e.delta?.type === "input_json_delta").map(e => e.delta.partial_json).join("");
    expect(JSON.parse(actual)).toEqual(custom ? { input } : JSON.parse(input));
  });

it.each([["max_output_tokens", "max_tokens"], ["content_filter", "refusal"]])(
  "retains an explicitly incomplete %s tool without a terminal output snapshot", async (reason, stop) => {
    const events = await convert([
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "c", name: "echo", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"value":' },
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason } } }
    ]);
    expect(events.at(-1)?.type).toBe("message_stop");
    expect(events.find(event => event.type === "message_delta").delta.stop_reason).toBe(stop);
  });

it.each([false, true])("requires Anthropic content completion before a successful terminal (closed=%s)", async closed => {
  const events = await convert(anthropicEvents(closed), true);
  expect(events.at(-1)?.type).toBe(closed ? "response.completed" : "response.failed");
  if (closed) expect(events.at(-1)?.response.output).toMatchObject([{ type: "function_call", arguments: '{"value":1}' }]);
});

it("reports the unclosed Anthropic tool through the HTTP stream and log", async () => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire(anthropicEvents(false)));
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } });
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Call echo", stream: true });
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(events.at(-1)?.type).toBe("response.failed");
  expect(log.stream_outcome).not.toBe("success");
});
