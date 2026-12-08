import { expect, it } from "vitest";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const terminal = (output: object[]) => ({ type: "response.completed", response: { status: "completed", output } });

function lateContent(shape: string) {
  const first = shape === "tool" ? { type: "function_call", call_id: "first", name: "echo", arguments: "{}" }
    : shape === "reasoning" ? { type: "reasoning", summary: [{ type: "summary_text", text: "first" }] }
      : message("first");
  return [
    { type: "response.output_text.delta", output_index: shape === "parts" ? 0 : 1,
      content_index: shape === "parts" ? 1 : 0, delta: "second" },
    terminal(shape === "parts" ? [{ ...first, content: [...message("first").content, ...message("second").content] }]
      : [first, message("second")])
  ];
}

it.each(["messages", "parts", "tool", "reasoning"])("rejects a late earlier %s block without emitting after the error", async shape => {
  const stream = createResponsesToAnthropicStream();
  stream.end(wire(lateContent(shape)));
  let output = "";
  for await (const chunk of stream) output += chunk;
  const events = sseDataFrames(output).map(data => JSON.parse(data));
  expect(events.at(-1)).toMatchObject({ type: "error", error: { type: "api_error" } });
  expect(events.filter(event => event.type === "error")).toHaveLength(1);
  expect(events.some(event => event.type === "message_stop")).toBe(false);
  expect(events.filter(event => event.type === "content_block_start").map(event => event.index)).toEqual([0]);
  expect(events.filter(event => event.type === "content_block_delta").map(event => event.delta.text)).toEqual(["second"]);
});

it.each([false, true])("preserves ordered content with streamed prefix=%s", async streamed => {
  const stream = createResponsesToAnthropicStream();
  let output = "";
  stream.on("data", chunk => { output += chunk; });
  const ended = new Promise<void>((resolve, reject) => { stream.on("end", resolve); stream.on("error", reject); });
  if (streamed) {
    stream.write(wire([{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "first" }]));
    expect(output).toContain('"text":"first"');
  }
  stream.end(wire([terminal([{ ...message("first"), content: [...message("first").content, ...message("second").content] }])]));
  await ended;
  const events = sseDataFrames(output).map(data => JSON.parse(data));
  expect(events.at(-1).type).toBe("message_stop");
  expect(events.filter(event => event.type === "content_block_start").map(event => event.index)).toEqual([0, 1]);
  expect(events.filter(event => event.type === "content_block_delta").map(event => event.delta.text)).toEqual(["first", "second"]);
});

it.each(["messages", "parts", "tool"])("records HTTP conversion failure for late %s instead of success", async shape => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire(lateContent(shape)));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: ""
  } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", {
    model: "fixture", max_tokens: 16, messages: [{ role: "user", content: "hi" }], stream: true
  });
  const events = sseDataFrames(await response.text()).map(data => JSON.parse(data));
  expect(events.at(-1).type).toBe("error");
  expect(events.some(event => event.type === "message_stop")).toBe(false);
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log.stream_outcome).not.toBe("success");
});
