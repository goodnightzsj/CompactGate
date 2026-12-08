import { expect, it } from "vitest";
import { createAnthropicToResponsesStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const tool = (index: number, args: string, closed: boolean) => [
  { type: "content_block_start", index, content_block: { type: "tool_use", id: `call_${index}`, name: "echo", input: {} } },
  { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: args } },
  ...(closed ? [{ type: "content_block_stop", index }] : [])
];

for (const closed of [false, true]) it.each(["tool_use", "max_tokens", "refusal"])(
  `preserves tool termination over HTTP (stop=%s closed=${closed})`, async stop => {
    const incomplete = stop !== "tool_use";
    const args = incomplete ? '{"value":' : '{"value":1}';
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire([
        { type: "message_start", message: { id: "msg_fixture", model: "synthetic", content: [] } },
        ...tool(0, args, closed),
        { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 2 } },
        { type: "message_stop" }
      ]));
    });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } });
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", stream: true, input: "Call echo",
      tools: [{ type: "function", name: "echo", parameters: { type: "object" } }] });
    const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(events.at(-1)?.type).toBe(incomplete ? "response.incomplete" : closed ? "response.completed" : "response.failed");
    const successful = !incomplete && closed;
    expect(events.filter(event => event.type === "response.function_call_arguments.done")).toHaveLength(successful ? 1 : 0);
    expect(events.filter(event => event.type === "response.output_item.done" && event.item.type === "function_call")).toHaveLength(successful ? 1 : 0);
    if (incomplete || closed) expect(events.at(-1)?.response.output).toMatchObject([
      { type: "function_call", arguments: args, status: incomplete ? "incomplete" : "completed" }
    ]);
    if (successful) expect(log.stream_outcome).toBe("success");
    else expect(log.stream_outcome).not.toBe("success");
  });

it.each(["tool_use", "max_tokens", "error", "disconnect"])("waits for the message terminal before finishing multiple tools: %s", async stop => {
  const stream = createAnthropicToResponsesStream();
  let output = "";
  stream.on("data", chunk => { output += chunk; });
  stream.write(wire([...tool(0, '{"value":1}', true), ...tool(1, "", true)]));
  expect(output).not.toContain('"type":"response.function_call_arguments.done"');
  expect(output).not.toContain('"type":"response.output_item.done"');
  stream.end(wire(stop === "disconnect" ? [] : stop === "error"
    ? [{ type: "error", error: { type: "api_error", message: "Synthetic failure" } }, { type: "message_stop" }]
    : [{ type: "message_delta", delta: { stop_reason: stop } }, { type: "message_stop" }]));
  await new Promise<void>((resolve, reject) => { stream.on("end", resolve); stream.on("error", reject); });
  const events = sseDataFrames(output).map(frame => JSON.parse(frame));
  expect(events.at(-1)?.type).toBe(stop === "tool_use" ? "response.completed" : stop === "max_tokens" ? "response.incomplete" : "response.failed");
  expect(events.filter(event => event.type === "response.function_call_arguments.done")).toHaveLength(stop === "tool_use" ? 2 : 0);
  if (stop === "tool_use" || stop === "max_tokens") expect(events.at(-1)?.response.output).toMatchObject([
    { call_id: "call_0", arguments: '{"value":1}', status: stop === "tool_use" ? "completed" : "incomplete" },
    { call_id: "call_1", arguments: stop === "tool_use" ? "{}" : "", status: stop === "tool_use" ? "completed" : "incomplete" }
  ]);
});
