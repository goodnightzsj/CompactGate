import { once } from "node:events";
import { expect, it } from "vitest";
import { createChatToAnthropicResponseTransform, createChatToResponsesResponseTransform } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";

const chunk = (fn: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: {
  tool_calls: [{ index: 0, id: "call_1", type: "function", function: fn }]
} }] })}\n\n`;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it.each([createChatToResponsesResponseTransform, createChatToAnthropicResponseTransform])("publishes a complete tool name and streams arguments", async convert => {
  const { stream } = convert(200, { "content-type": "text/event-stream" });
  let wire = "";
  stream.on("data", data => { wire += data; });
  const ended = once(stream, "end");
  stream.write(chunk({ name: "get_", arguments: "" }));
  await tick();
  expect(wire).not.toContain('"name":"get_"');
  stream.write(chunk({ name: "weather", arguments: '{"city":' }));
  await tick();
  expect(wire).toContain('"name":"get_weather"');
  expect(wire).toContain('city');
  stream.end(chunk({ arguments: '"A"}' }) + "data: [DONE]\n\n");
  await ended;
  const events = sseDataFrames(wire).map(s => JSON.parse(s));
  const args = events.flatMap(e => e.type === "response.function_call_arguments.delta" ? [e.delta]
    : e.delta?.type === "input_json_delta" ? [e.delta.partial_json] : []);
  expect(args.join("")).toBe('{"city":"A"}');
  expect(["message_stop", "response.completed"]).toContain(events.at(-1).type);
});

it("cannot complete a different tool name after its arguments have been published", async () => {
  const { stream } = createChatToResponsesResponseTransform(200, { "content-type": "text/event-stream" });
  stream.end(chunk({ name: "get_", arguments: "{" }) +
    chunk({ name: "weather", arguments: "}" }) + "data: [DONE]\n\n");
  let wire = "";
  for await (const c of stream) wire += c;
  const events = sseDataFrames(wire).map(s => JSON.parse(s));
  expect(events.at(-1).type).toBe("response.failed");
  expect(events.some(e => e.type === "response.output_item.done")).toBe(false);
});
