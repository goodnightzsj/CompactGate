import { expect, it } from "vitest";
import { openAiResponseToAnthropic, responsesRequestToAnthropic } from "../src/server/protocol-conversion.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const tool = (args: unknown) => ({ type: "function_call", call_id: "call_synthetic", name: "echo", arguments: args });

for (const args of [[], [1], 42, true]) {
  it(`rejects nonobject JSON tool input ${JSON.stringify(args)}`, () => {
    expect(() => openAiResponseToAnthropic(Buffer.from(JSON.stringify({ status: "completed", output: [tool(args)] })), 200)).toThrow();
  });
  it(`rejects nonobject request tool input ${JSON.stringify(args)}`, () => {
    expect(() => responsesRequestToAnthropic(Buffer.from(JSON.stringify({ model: "synthetic", input: [tool(args)] })))).toThrow();
  });
  it.each(["added", "delta", "arguments-done", "item-done", "terminal"])(`rejects malformed tool input ${JSON.stringify(args)} at %s`, async stage => {
    const stream = createResponsesToAnthropicStream();
    const item = tool(args);
    const event = stage === "added" ? { type: "response.output_item.added", item }
      : stage === "delta" ? { ...item, type: "response.function_call_arguments.delta", delta: args }
      : stage === "arguments-done" ? { ...item, type: "response.function_call_arguments.done" }
      : { type: "response.output_item.done", item };
    const terminal = { type: "response.completed", response: { status: "completed", output: [stage === "terminal" ? item : tool("{}")] } };
    stream.end((stage === "terminal" ? [terminal] : [event, terminal]).map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    let output = "";
    for await (const chunk of stream) output += chunk;
    const events = sseDataFrames(output).map(frame => JSON.parse(frame));
    expect(events.at(-1)?.type).toBe("error");
  });
}

it.each([null, undefined, "", "{}", "{\"value\":1}", {}, { value: 1 }])("keeps supported empty and object input %s", args => {
  const output = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify({ status: "completed", output: [tool(args)] })), 200).toString());
  expect(output.content[0].input).toEqual(typeof args === "string" ? JSON.parse(args || "{}") : args ?? {});
});

it("retains object argument snapshots in the stream", async () => {
  const stream = createResponsesToAnthropicStream();
  stream.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [tool({ value: 1 })] } })}\n\n`);
  let output = "";
  for await (const chunk of stream) output += chunk;
  const events = sseDataFrames(output).map(frame => JSON.parse(frame));
  expect(events.at(-1).type).toBe("message_stop");
  expect(JSON.parse(events.filter(event => event.delta?.type === "input_json_delta").map(event => event.delta.partial_json).join(""))).toEqual({ value: 1 });
});

it.each([false, true])("rejects malformed tool input over HTTP, stream=%s", async stream => {
  const body = { status: "completed", output: [tool([1])] };
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    if (!stream) writeJsonResponse(res, body);
    else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: body })}\n\n`);
    }
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url,
    upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: "" } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 16, stream,
    messages: [{ role: "user", content: "Call echo" }] });
  const text = await response.text();
  expect(stream ? sseDataFrames(text).map(frame => JSON.parse(frame)).at(-1).type : JSON.parse(text).type).toBe("error");
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log.stream_outcome).not.toBe("success");
  expect(log.error_summary).toBeTruthy();
});
