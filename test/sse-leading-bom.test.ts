import { Readable, type Duplex } from "node:stream";
import { expect, it } from "vitest";
import { createAnthropicToResponsesStream, createChatToResponsesStream, createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { createCodexResponseTransform } from "../src/server/oauth-response.js";
import { createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { createSseFrameDecoder, sseDataFrames } from "../src/server/sse-frames.js";
import { extractResponseModelFromText } from "../src/server/response-model.js";

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const answer = "left\uFEFFright";
const response = { id: "resp_fixture", model: "synthetic", status: "completed", output: [
  { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: answer, annotations: [] }] }
], usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } };
const terminal = { type: "response.completed", response };

async function collect(stream: Duplex, source: string, bom: boolean) {
  const data = Buffer.from((bom ? "\uFEFF" : "") + source);
  Readable.from([Buffer.alloc(0), data.subarray(0, 1), data.subarray(1, 2), data.subarray(2)]).pipe(stream);
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

it.each([false, true])("Responses terminal keeps its answer with a leading BOM=%s", async bom => {
  const events = sseDataFrames(await collect(createResponsesToAnthropicStream(), frame(terminal), bom)).map(data => JSON.parse(data));
  expect(events.at(-1)?.type).toBe("message_stop");
  expect(events.filter(event => event.delta?.type === "text_delta").map(event => event.delta.text).join("")).toBe(answer);
});

it.each([false, true])("Chat terminal keeps its answer with a leading BOM=%s", async bom => {
  const text = await collect(createChatToResponsesStream(), frame({ id: "chat_fixture", model: "synthetic",
    choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop" }] }) + "data: [DONE]\n\n", bom);
  const events = sseDataFrames(text).map(data => JSON.parse(data));
  expect(events.at(-1)?.type).toBe("response.completed");
  expect(events.at(-1)?.response.output[0]?.content[0]?.text).toBe(answer);
});

it.each([false, true])("Messages first-frame identity and input usage survive BOM=%s", async bom => {
  const source = [
    { type: "message_start", message: { id: "msg_fixture", model: "synthetic", usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" }
  ].map(frame).join("");
  const events = sseDataFrames(await collect(createAnthropicToResponsesStream(), source, bom)).map(data => JSON.parse(data));
  expect(events[0]?.type).toBe("response.created");
  expect(events.at(-1)?.response).toMatchObject({ id: "msg_fixture", model: "synthetic", usage: { input_tokens: 12, output_tokens: 3 } });
});

it.each([false, true])("Codex SSE to JSON preserves a single terminal with BOM=%s", async bom => {
  const transform = createCodexResponseTransform(200, { "content-type": "text/event-stream" }, false)!;
  expect(JSON.parse(await collect(transform.stream, frame(terminal), bom))).toMatchObject(response);
});

it.each([false, true])("observes native terminal across fragmented BOM=%s", async bom => {
  const wire = Buffer.from((bom ? "\uFEFF" : "") + frame(terminal));
  const observer = createOpenAiStreamObserver({ "content-type": "text/event-stream" })!;
  for (const part of [Buffer.alloc(0), wire.subarray(0, 1), wire.subarray(1, 2), wire.subarray(2)]) observer.observe(part);
  expect(await observer.finish()).toMatchObject({ sawCompletedEvent: true, usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } });
  expect(sseDataFrames(wire.toString()).map(data => JSON.parse(data))).toEqual([terminal]);
  expect(extractResponseModelFromText(wire.toString())).toBe("synthetic");
});

it("removes exactly one stream-leading BOM at every UTF-8 split", () => {
  const wire = Buffer.from("\uFEFF\uFEFFdata: ignored\n\ndata: left\uFEFFright\n\n\uFEFFdata: ignored later\n\n");
  for (let split = 0; split <= wire.length; split++) {
    const frames: string[] = [];
    const decoder = createSseFrameDecoder(frame => frames.push(frame));
    decoder.write(wire.subarray(0, split));
    decoder.write(wire.subarray(split));
    decoder.end();
    expect(frames).toEqual(["\uFEFFdata: ignored", "data: left\uFEFFright", "\uFEFFdata: ignored later"]);
  }
  expect(sseDataFrames(wire.toString())).toEqual([answer]);
});

it.each(["\uFEFF\uFEFF", ": heartbeat\n\n\uFEFF"])("does not accept a BOM-prefixed data field after stream start: %j", async prefix => {
  const transform = createCodexResponseTransform(200, { "content-type": "text/event-stream" }, false)!;
  expect(JSON.parse(await collect(transform.stream, prefix + frame(terminal), false)).status).toBe("failed");
  expect(extractResponseModelFromText(prefix + frame(terminal))).toBeNull();
});
