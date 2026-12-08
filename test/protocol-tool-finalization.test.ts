import { expect, it } from "vitest";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const tool = (args: string) => ({ type: "function_call", call_id: "call_fixture", name: "echo", arguments: args });
const stages = ["arguments", "item", "response"] as const;

async function convert(args: string, stage: typeof stages[number], reason: string | null = null) {
  const response = { status: reason ? "incomplete" : "completed", output: [tool(args)],
    ...(reason ? { incomplete_details: { reason } } : {}) };
  const events: unknown[] = stage === "response" ? [] : [
    { type: "response.output_item.added", output_index: 0, item: tool("") },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: args },
    ...(stage === "arguments" ? [{ type: "response.function_call_arguments.done", output_index: 0, arguments: args }] : []),
    { type: "response.output_item.done", output_index: 0, item: tool(args) }
  ];
  events.push({ type: reason ? "response.incomplete" : "response.completed", response });
  const stream = createResponsesToAnthropicStream();
  stream.end(wire(events));
  let output = "";
  for await (const data of stream) output += data;
  return sseDataFrames(output).map(frame => JSON.parse(frame));
}

for (const stage of stages) it.each(['{"value":', "[]", "null", "42", '"text"'])(
  `rejects non-object function input at ${stage} completion: %s`, async args => {
    expect(() => openAiResponseToAnthropic(Buffer.from(JSON.stringify({ status: "completed", output: [tool(args)] })), 200)).toThrow();
    const events = await convert(args, stage);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { type: "api_error" } });
    expect(events.some(event => event.type === "message_stop")).toBe(false);
  });

for (const stage of stages) it.each(["", "{}", '{"value":1}'])(
  `preserves valid function input at ${stage} completion: %s`, async args => {
    const events = await convert(args, stage);
    expect(events.at(-1)?.type).toBe("message_stop");
    const input = events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join("");
    expect(JSON.parse(input || "{}")).toEqual(JSON.parse(args || "{}"));
  });

for (const input of ['{"value":1}', '{"value":']) it.each([["max_output_tokens", "max_tokens"], ["content_filter", "refusal"]])(
  `keeps explicit %s termination with tool input ${input}`, async (reason, stop) => {
    const events = await convert(input, "response", reason);
    expect(events.at(-1)?.type).toBe("message_stop");
    expect(events.find(event => event.type === "message_delta").delta.stop_reason).toBe(stop);
  });

it("records malformed completed tool arguments as an HTTP stream failure", async () => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire([{ type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [tool('{"value":')] } }]));
  });
  const app = await startApp(undefined, undefined, {
    claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: "" } }
  });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", stream: true, max_tokens: 32,
    messages: [{ role: "user", content: "call echo" }], tools: [{ name: "echo", input_schema: { type: "object" } }] });
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(events.at(-1)?.type).toBe("error");
  expect(log.stream_outcome).toBe("upstream_stream_error");
});
