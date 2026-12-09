import { expect, it } from "vitest";
import { createAnthropicPassthroughResponseTransform } from "../src/server/protocol-stream.js";
import { DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES } from "../src/server/upstream-response-buffer.js";

const data = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
const message = data({ type: "message_start", message: { content: [] } });
const delta = (index: number, fragment: unknown) => data({ type: "content_block_delta", index,
  delta: { type: "input_json_delta", partial_json: fragment } });
const open = (index: number, input: unknown, type = "tool_use") => data({ type: "content_block_start", index,
  content_block: { type, id: "fixture_" + index, name: "synthetic", input } });
const close = (index: number) => data({ type: "content_block_stop", index });
const stop = data({ type: "message_delta", delta: { stop_reason: "tool_use" } });
const terminal = data({ type: "message_stop" });
async function output(input: string) {
  const { stream } = createAnthropicPassthroughResponseTransform(200, { "content-type": "text/event-stream" })!;
  stream.end(input);
  let out = "";
  for await (const chunk of stream) out += chunk;
  expect(out.startsWith(input)).toBe(true);
  return out.slice(input.length);
}

it.each(["tool_use", "server_tool_use"])("only repairs closed %s blocks with complete JSON objects", async type => {
  for (const [parts, valid] of [
    [['{"city":'], false], [["null"], false], [["42"], false], [["[]"], false],
    [['{"city":', '"A"}'], true], [[], true], [["{}"], true]
  ] as const) {
    const raw = message + open(0, {}, type) + parts.map(part => delta(0, part)).join("") + close(0) + stop;
    expect(await output(raw)).toContain(valid ? "event: message_stop" : "event: error");
    expect(await output(raw + terminal)).toBe("");
  }
});

it("requires every tool's input and allows complete objects supplied on the start frame", async () => {
  const good = open(0, { city: "A" }) + close(0);
  expect(await output(message + good + stop)).toContain("event: message_stop");
  for (const bad of [open(1, []) + close(1), delta(1, "{}") + close(1),
    open(1, {}) + delta(1, 2) + close(1), open(1, {}) + delta(1, "{") + open(1, {}) + close(1)]) {
    expect(await output(message + bad + good + stop)).toContain("event: error");
  }
  expect(await output(message + stop)).toContain("event: error");
});

it.each(["tool_use", "server_tool_use"])("does not repair conflicting initial %s input and deltas as success", async type => {
  const initial = message + open(0, { query: "initial", scope: "keep" }, type);
  const conflicting = initial + delta(0, '{"query":"replacement"}') + close(0) + stop;
  expect(await output(conflicting)).toContain("event: error");
  expect(await output(conflicting + terminal)).toBe("");
  for (const suffix of ["", delta(0, ""), delta(0, " \n")]) {
    expect(await output(initial + suffix + close(0) + stop)).toContain("event: message_stop");
  }
});

it("exceeding the repair budget never cuts a native stream with a real terminator", async () => {
  const large = 'a'.repeat(DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES / 2);
  const raw = message + open(0, {}) + open(1, {}) + delta(0, '{"x":"' + large) + delta(1, '{"y":"' + large) +
    delta(0, '"}') + delta(1, '"}') + close(0) + close(1) + stop;
  expect(await output(raw)).toContain("event: error");
  expect(await output(raw + terminal)).toBe("");
  const initial = message + open(0, { x: large }) + open(1, { y: large }) + close(0) + close(1) + stop;
  expect(await output(initial)).toContain("event: error");
  expect(await output(initial + terminal)).toBe("");
});

it.each(["tool_use", "server_tool_use"])("preserves deep %s inputs when local serialization cannot validate a repair", async type => {
  const input = '{"nest":'.repeat(12000) + '1' + '}'.repeat(12000);
  const raw = message + `data: {"type":"content_block_start","index":0,"content_block":{"type":"${type}","id":"fixture","name":"synthetic","input":${input}}}\n\n` + close(0) + stop;
  expect(await output(raw + terminal)).toBe("");
  expect(await output(raw)).toContain("event: error");
});

it.each([{}, { stop_reason: null }])("repairs text EOF after a usage-only message delta: %j", async reason => {
  const text = message + data({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Hello" } }) + close(0);
  const tail = await output(text + data({ type: "message_delta", delta: reason, usage: { output_tokens: 2 } }));
  expect(tail).toContain('"stop_reason":"end_turn"');
  expect(tail).toContain('"output_tokens":2');
  expect(tail).toContain("event: message_stop");
  expect(await output(text + data({ type: "message_delta", delta: { stop_reason: "end_turn" } })))
    .toBe("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
});
