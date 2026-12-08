import { expect, it } from "vitest";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");

for (const type of ["function_call", "custom_tool_call"] as const) {
  const custom = type === "custom_tool_call";
  const field = custom ? "input" : "arguments";
  const eventType = custom ? "custom_tool_call_input" : "function_call_arguments";
  const first = custom ? "first" : '{"value":1}';
  const item = { id: "item_fixture", type, call_id: "call_fixture", name: "echo", [field]: first };
  const added = { type: "response.output_item.added", output_index: 0, item: { ...item, [field]: "" } };
  const delta = (text: string) => ({ type: `response.${eventType}.delta`, output_index: 0, delta: text });
  const done = { type: `response.${eventType}.done`, output_index: 0, [field]: first };

  it.each(["input", "name", "call_id", "kind", "late delta", "extended snapshot", "late identity delta"])(
    `${type} rejects inconsistent %s without a successful terminal`, async change => {
    const last = { ...item,
      ...(change === "input" ? { [field]: custom ? "second" : '{"value":2}' } : {}),
      ...(change === "extended snapshot" ? { [field]: first + " " } : {}),
      ...(change === "name" || change === "call_id" ? { [change]: "changed" } : {}),
      ...(change === "kind" ? { type: custom ? "function_call" : "custom_tool_call", input: first, arguments: first } : {}) };
    const events = [
      ...(change === "late identity delta" ? [] : [added]), delta(first), done,
      ...(["late delta", "late identity delta"].includes(change) ? [delta(" ")] : []),
      { type: "response.output_item.done", output_index: 0, item: last },
      { type: "response.completed", response: { status: "completed", output: [last] } }
    ];
    const output = await convert(events);
    expect(output.at(-1)?.type).toBe("error");
    expect(output.filter(event => event.type === "error")).toHaveLength(1);
    expect(output.some(event => event.type === "message_stop")).toBe(false);
  });

  it.each(["complete", "prefix", "late identity"])(`${type} keeps consistent %s snapshots`, async timing => {
    const output = await convert([
      ...(timing === "late identity" ? [] : [added]), delta(timing === "prefix" ? first.slice(0, 3) : first), done,
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { status: "completed", output: [item] } }
    ]);
    expect(output.at(-1)?.type).toBe("message_stop");
    expect(output.filter(event => event.type === "content_block_start")).toHaveLength(1);
    expect(output.filter(event => event.type === "content_block_stop")).toHaveLength(1);
    const input = output.flatMap(event => event.delta?.type === "input_json_delta" ? [event.delta.partial_json] : []).join("");
    expect(input).toBe(custom ? JSON.stringify({ input: first }) : first);
  });
}

async function convert(events: unknown[]) {
  const transform = createResponsesToAnthropicStream();
  transform.end(wire(events));
  let output = "";
  for await (const chunk of transform) output += chunk;
  return sseDataFrames(output).map(frame => JSON.parse(frame));
}

it("records a conflicting final tool snapshot as a failed HTTP stream", async () => {
  const item = { id: "item_fixture", type: "function_call", call_id: "call_fixture", name: "echo", arguments: '{"value":2}' };
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire([
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"value":1}' },
      { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"value":1}' },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item] } }
    ]));
  });
  const app = await startApp(undefined, undefined, {
    claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: "" } }
  });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "fixture", stream: true, max_tokens: 128,
    messages: [{ role: "user", content: "Call echo" }], tools: [{ name: "echo", input_schema: { type: "object" } }] });
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect.soft(events.at(-1)?.type).toBe("error");
  expect.soft(log.stream_outcome).toBe("upstream_stream_error");
  expect.soft(log.error_summary).toContain("tool");
});
