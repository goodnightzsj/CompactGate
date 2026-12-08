import { expect, it } from "vitest";
import { createChatToAnthropicResponseTransform, createChatToResponsesStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const chat = (reason: string, args: string) => [
  { id: "chat_fixture", model: "synthetic", choices: [{ index: 0, delta: { tool_calls: [
    { index: 0, id: "call_fixture", type: "function", function: { name: "echo", arguments: args } }
  ] }, finish_reason: null }] },
  { id: "chat_fixture", model: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: reason }] }
].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";

it.each(["length", "content_filter", "tool_calls"].flatMap(reason => [false, true].map(anthropic => ({ reason, anthropic }))))(
  "retains Chat tool termination: $reason (anthropic=$anthropic)", async ({ reason, anthropic }) => {
    const args = reason === "tool_calls" ? '{"value":1}' : '{"value":';
    const transform = anthropic ? createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream
      : createChatToResponsesStream();
    transform.end(chat(reason, args));
    let text = "";
    for await (const chunk of transform) text += chunk;
    const events = sseDataFrames(text).map(frame => JSON.parse(frame));
    if (anthropic) {
      expect(events.at(-1)?.type).toBe("message_stop");
      expect(events.find(event => event.type === "message_delta")?.delta.stop_reason)
        .toBe(reason === "length" ? "max_tokens" : reason === "content_filter" ? "refusal" : "tool_use");
      expect(events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join("")).toBe(args);
    } else {
      const incomplete = reason !== "tool_calls";
      expect(events.at(-1)?.type).toBe(incomplete ? "response.incomplete" : "response.completed");
      expect(events.at(-1)?.response.output).toMatchObject([{ type: "function_call", arguments: args,
        status: incomplete ? "incomplete" : "completed" }]);
      expect(events.some(event => event.type === "response.function_call_arguments.done")).toBe(!incomplete);
    }
  });

it.each(["length", "content_filter"])("preserves %s through the Claude HTTP conversion", async reason => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(chat(reason, '{"value":'));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_chat", api_key: "synthetic", api_key_env: ""
  } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", stream: true, max_tokens: 5,
    messages: [{ role: "user", content: "echo" }], tools: [{ name: "echo", input_schema: { type: "object" } }] });
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  expect(events.at(-1)?.type).toBe("message_stop");
  expect(events.find(event => event.type === "message_delta")?.delta.stop_reason).toBe(reason === "length" ? "max_tokens" : "refusal");
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log.error_summary).toBeNull();
});
