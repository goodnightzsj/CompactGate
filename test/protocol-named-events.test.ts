import { Readable, type Duplex } from "node:stream";
import { expect, it } from "vitest";
import { createAnthropicPassthroughResponseTransform, createAnthropicToResponsesCompactionStream, createAnthropicToResponsesStream, createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { createCodexResponseTransform } from "../src/server/oauth-response.js";
import { createAnthropicStreamObserver, createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { sseDataFrames, sseFrameData } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const frame = (type: string, value: object, redundant = true) => `event: ${type}\ndata: ${JSON.stringify({ ...(redundant ? { type } : {}), ...value })}\n\n`;
const response = { id: "resp_fixture", model: "synthetic", status: "completed", output: [
  { id: "msg_fixture", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Retained answer.", annotations: [] }] }
], usage: { input_tokens: 5, output_tokens: 3 } };
const responses = (redundant: boolean) => frame("response.completed", { response }, redundant);
const anthropic = (redundant: boolean, compact = false) =>
  frame("message_start", { message: { id: "msg_fixture", model: "synthetic", usage: { input_tokens: 5, output_tokens: 0 } } }) +
  frame("content_block_start", { index: 0, content_block: compact ? { type: "compaction", content: "" } : { type: "text", text: "" } }) +
  frame("content_block_delta", { index: 0, delta: compact ? { type: "compaction_delta", content: "Retained answer." } : { type: "text_delta", text: "Retained answer." } }) +
  frame("content_block_stop", { index: 0 }) +
  frame("message_delta", { delta: { stop_reason: compact ? "compaction" : "end_turn" }, usage: { output_tokens: 3 } }) +
  frame("message_stop", {}, redundant);

async function collect(stream: Duplex, source: string) {
  Readable.from([Buffer.from(source)]).pipe(stream);
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

it("keeps an untyped Responses error terminal even before a late completion", async () => {
  const wire = 'data: {"error":{"message":"Synthetic failure"}}\n\n' + responses(true);
  const frames = sseDataFrames(await collect(createResponsesToAnthropicStream(), wire));
  expect(frames.map(data => JSON.parse(data))).toEqual([
    { type: "error", error: { type: "api_error", message: "Synthetic failure" } }
  ]);
});

for (const redundant of [false, true]) {
  it(`Responses conversion accepts the existing named terminal contract (type=${redundant})`, async () => {
    const source = responses(redundant);
    const observer = createOpenAiStreamObserver({ "content-type": "text/event-stream" })!;
    observer.observe(Buffer.from(source));
    expect(await observer.finish()).toMatchObject({ sawCompletedEvent: true, sawFailedEvent: false });
    const text = await collect(createResponsesToAnthropicStream(), source);
    const events = sseDataFrames(text).map(value => JSON.parse(value));
    expect.soft(events.at(-1)?.type).toBe("message_stop");
    expect.soft(events.some(event => event.delta?.text === "Retained answer.")).toBe(true);
  });

  for (const compact of [false, true]) it(`Messages conversion accepts named message_stop (type=${redundant}, compact=${compact})`, async () => {
    const source = anthropic(redundant, compact);
    const observer = createAnthropicStreamObserver({ "content-type": "text/event-stream" })!;
    observer.observe(Buffer.from(source));
    expect(await observer.finish()).toMatchObject({ sawCompletedEvent: true, sawFailedEvent: false });
    const text = await collect(compact ? createAnthropicToResponsesCompactionStream() : createAnthropicToResponsesStream(), source);
    const events = sseDataFrames(text).map(value => JSON.parse(value));
    expect(events.at(-1)?.type).toBe("response.completed");
  });

  it(`Codex aggregation accepts named response.done (type=${redundant})`, async () => {
    const source = frame("response.done", { response }, redundant);
    const observer = createOpenAiStreamObserver({ "content-type": "text/event-stream" }, { sourceStreamProtocol: "codex" })!;
    observer.observe(Buffer.from(source));
    expect(await observer.finish()).toMatchObject({ sawCompletedEvent: true, sawFailedEvent: false });
    const transform = createCodexResponseTransform(200, { "content-type": "text/event-stream" }, false)!;
    const text = await collect(transform.stream, source);
    expect(JSON.parse(text)).toMatchObject(response);
  });
}

it.each([false, true])("HTTP Messages client receives the answer with terminal redundant type=%s", async redundant => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(responses(redundant));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: ""
  } } });
  const result = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 32, stream: true,
    messages: [{ role: "user", content: "Hello" }] });
  const events = sseDataFrames(await result.text()).map(value => JSON.parse(value));
  expect.soft(events.at(-1)?.type).toBe("message_stop");
  expect.soft(events.some(event => event.delta?.text === "Retained answer.")).toBe(true);
});

it("handles named events throughout a message without duplicating the native terminator", async () => {
  const source = anthropic(false).replace(/"type":"(?:message_start|content_block_start|content_block_delta|content_block_stop|message_delta)",/g, "");
  const events = sseDataFrames(await collect(createAnthropicToResponsesStream(), source)).map(value => JSON.parse(value));
  expect(events.at(-1)?.response).toMatchObject({ status: "completed", usage: { input_tokens: 5, output_tokens: 3 } });
  expect(events.at(-1)?.response.output[0].content[0].text).toBe("Retained answer.");
  const native = createAnthropicPassthroughResponseTransform(200, { "content-type": "text/event-stream" })!;
  expect(await collect(native.stream, source)).toBe(source);
});

it.each(["{broken", "null", "[]", '{"type":null}', '{"type":"response.failed"}'])(
  "preserves malformed or conflicting data instead of inventing a completed event: %s", data => {
    expect(sseFrameData(`event: response.completed\ndata: ${data}`)).toBe(data);
  }
);

it("uses the last event field, retains multiline data and does not consume a second BOM", () => {
  const raw = 'event: ignored\revent: response.completed\rdata: {"response":\rdata: {"status":"completed"}}';
  expect(JSON.parse(sseFrameData(raw))).toEqual({ type: "response.completed", response: { status: "completed" } });
  expect(sseFrameData('event: response.completed\nevent:\ndata: {}')).toBe("{}");
  expect(sseFrameData('\uFEFFevent: response.completed\ndata: {}')).toBe("{}");
});

it("keeps Codex malformed JSON an error and retains late named failure evidence", async () => {
  const malformed = createCodexResponseTransform(200, { "content-type": "text/event-stream" }, false)!;
  await expect(collect(malformed.stream, 'event: response.done\ndata: {broken\n\n')).rejects.toThrow("invalid SSE");
  const late = createCodexResponseTransform(200, { "content-type": "text/event-stream" }, false)!;
  expect(JSON.parse(await collect(late.stream, frame("response.done", { response }, false) +
    frame("error", { error: { message: "Synthetic late failure" } }, false)))).toMatchObject(response);
  expect(late.translationError).toContain("Synthetic late failure");
});
