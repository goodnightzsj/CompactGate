import { once } from "node:events";
import { expect, it } from "vitest";
import { createChatToAnthropicResponseTransform, createChatToResponsesResponseTransform } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const chunk = (fn: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: {
  tool_calls: [{ index: 0, id: "call_1", type: "function", function: fn }]
} }] })}\n\n`;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it.each([createChatToResponsesResponseTransform, createChatToAnthropicResponseTransform].flatMap(convert =>
  [["get_", "weather"], ["echo_", "echo_"]].map(([first, second]) => ({ convert, first, second }))))(
  "publishes a complete tool name $first$second and streams arguments", async ({ convert, first, second }) => {
  const { stream } = convert(200, { "content-type": "text/event-stream" });
  let wire = "";
  stream.on("data", data => { wire += data; });
  const ended = once(stream, "end");
  stream.write(chunk({ name: first, arguments: "" }));
  await tick();
  expect(wire).not.toContain(`"name":"${first}"`);
  stream.write(chunk({ name: second, arguments: '{"city":' }));
  await tick();
  expect(wire).toContain(`"name":"${first}${second}"`);
  expect(wire).toContain('city');
  // Repeating the complete name after arguments start remains compatible.
  stream.end(chunk({ name: first + second, arguments: '"A"}' }) + "data: [DONE]\n\n");
  await ended;
  const events = sseDataFrames(wire).map(s => JSON.parse(s));
  const args = events.flatMap(e => e.type === "response.function_call_arguments.delta" ? [e.delta]
    : e.delta?.type === "input_json_delta" ? [e.delta.partial_json] : []);
  expect(args.join("")).toBe('{"city":"A"}');
  expect(["message_stop", "response.completed"]).toContain(events.at(-1).type);
});

it.each(["responses", "messages"])("preserves repeated name fragments through %s HTTP", async client => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(chunk({ name: "echo_", arguments: "" }) +
      chunk({ name: "echo_", arguments: "{}" }) + "data: [DONE]\n\n");
  });
  const app = await startApp(upstream.url, undefined, {
    primary: { upstream_protocol: "openai_chat", api_key: "synthetic", api_key_env: "" },
    claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_chat", api_key: "synthetic", api_key_env: "" } }
  });
  const response = await postJson(app.url, client === "responses" ? "/v1/responses" : "/anthropic/v1/messages", {
    model: "fixture", stream: true, max_tokens: 128,
    ...(client === "responses"
      ? { input: "Call echo_echo_", tools: [{ type: "function", name: "echo_echo_", parameters: { type: "object" } }] }
      : { messages: [{ role: "user", content: "Call echo_echo_" }], tools: [{ name: "echo_echo_", input_schema: { type: "object" } }] })
  });
  expect(response.status).toBe(200);
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  const names = events.flatMap(event => event.type === "response.output_item.added" && event.item?.type === "function_call"
    ? [event.item.name] : event.type === "content_block_start" && event.content_block?.type === "tool_use" ? [event.content_block.name] : []);
  expect(names).toEqual(["echo_echo_"]);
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
