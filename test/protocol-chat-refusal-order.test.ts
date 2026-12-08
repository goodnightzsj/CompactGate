import { expect, it } from "vitest";
import { createChatToAnthropicResponseTransform, createChatToResponsesStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const frame = (delta: unknown, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: "chat", model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const tool = { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "lookup", arguments: "{}" } }] };

it.each([false, true].flatMap(anthropic => [false, true].map(toolBetweenParts => ({ anthropic, toolBetweenParts }))))(
  "completes mixed Chat content/refusal with tool interleaving: anthropic=$anthropic between=$toolBetweenParts", async ({ anthropic, toolBetweenParts }) => {
    const transform = anthropic ? createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream : createChatToResponsesStream();
    transform.end((toolBetweenParts ? frame({ content: "I can explain." }) + frame(tool) : frame(tool) + frame({ content: "I can explain." }))
      + frame({ refusal: "I cannot perform that action." }) + frame({}, "tool_calls") + "data: [DONE]\n\n");
    let output = "";
    for await (const chunk of transform as AsyncIterable<Buffer>) output += chunk;
    const events = sseDataFrames(output).map(data => JSON.parse(data));
    expect(events.at(-1).type).toBe(anthropic ? "message_stop" : "response.completed");
    expect(output).toContain("I can explain.");
    expect(output).toContain("I cannot perform that action.");
    expect(output).toContain("lookup");
  }
);

const source = frame({ content: "I can explain." }) + frame(tool) + frame({ refusal: "I cannot perform that action." }) + frame({}, "tool_calls") + "data: [DONE]\n\n";

it.each([false, true].flatMap(reverse => ["before", "between", "after"].flatMap(position =>
  [false, true].map(delayed => ({ reverse, position, delayed })))))(
  "orders new text parts and delayed tools: reverse=$reverse position=$position delayed=$delayed", async ({ reverse, position, delayed }) => {
    const text = frame({ content: "Explanation." });
    const refusal = frame({ refusal: "Refusal." });
    const parts = reverse ? [refusal, text] : [text, refusal];
    const toolStart = delayed ? frame({ tool_calls: [{ index: 0, function: { name: "look", arguments: "" } }] }) : frame(tool);
    const sequence = position === "before" ? [toolStart, ...parts] : position === "after" ? [...parts, toolStart]
      : [parts[0], toolStart, parts[1]];
    if (delayed) sequence.push(frame({ tool_calls: [{ index: 0, id: "call", function: { name: "up", arguments: "{}" } }] }));
    sequence.push(frame(reverse ? { refusal: " Still." } : { content: " More." }), frame({}, "tool_calls"), "data: [DONE]\n\n");
    for (const anthropic of [false, true]) {
      const stream = anthropic ? createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream
        : createChatToResponsesStream();
      stream.end(sequence.join(""));
      let wire = "";
      for await (const chunk of stream as AsyncIterable<Buffer>) wire += chunk;
      const events = sseDataFrames(wire).map(data => JSON.parse(data));
      expect(events.at(-1).type).toBe(anthropic ? "message_stop" : "response.completed");
      if (!anthropic) {
        const added = events.filter(event => event.type === "response.output_item.added");
        expect(added.map(event => event.output_index)).toEqual(added.map((_event, index) => index));
        expect(events.map(event => event.sequence_number)).toEqual(events.map((_event, index) => index));
        const output = events.at(-1).response.output;
        expect(output.map((item: { id: string }) => item.id)).toEqual(added.map(event => event.item.id));
        const expected = position === "before" ? ["function_call", "message"] : position === "after" ? ["message", "function_call"]
          : ["message", "function_call", "message"];
        expect(output.map((item: { type: string }) => item.type)).toEqual(expected);
        expect(output.filter((item: { type: string }) => item.type === "message").flatMap((item: { content: unknown[] }) => item.content)).toHaveLength(2);
      } else {
        const expected = position === "before" ? ["tool_use", "text", "text"] : position === "after" ? ["text", "text", "tool_use"]
          : ["text", "tool_use", "text"];
        expect(events.filter(event => event.type === "content_block_start").map(event => event.content_block.type)).toEqual(expected);
      }
    }
  }
);

it.each([false, true])("HTTP Chat to Messages retains late refusal, stream=%s", async stream => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
    res.end(stream ? source : JSON.stringify({ id: "chat", model: "fixture", choices: [{ index: 0, finish_reason: "tool_calls", message: {
      role: "assistant", content: "I can explain.", refusal: "I cannot perform that action.", tool_calls: tool.tool_calls
    } }] }));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url, api_key: "synthetic", api_key_env: "", upstream_protocol: "openai_chat" } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "fixture", stream, max_tokens: 64,
    messages: [{ role: "user", content: "Explain, call lookup, then refuse the other action." }],
    tools: [{ name: "lookup", input_schema: { type: "object", properties: {} } }] });
  const body = await response.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(response.status).toBe(200);
  expect.soft(body).toContain("I cannot perform that action.");
  expect.soft(log.error_summary).toBeNull();
  if (stream) expect(sseDataFrames(body).map(data => JSON.parse(data)).at(-1).type).toBe("message_stop");
  else expect(JSON.parse(body).stop_reason).toBe("tool_use");
});
