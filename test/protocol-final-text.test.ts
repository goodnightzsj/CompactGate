import { expect, it } from "vitest";
import { openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const full = "The final answer.";
const part = (text: string) => ({ type: "output_text", text });
const message = (text: string) => ({ type: "message", role: "assistant", content: [part(text)] });
const delta = (text: string, output_index = 0) => ({ type: "response.output_text.delta", output_index, content_index: 0, delta: text });
const done = (text: string) => ({ type: "response.output_text.done", output_index: 0, content_index: 0, text });
const item = (text: string) => ({ type: "response.output_item.done", output_index: 0, item: message(text) });
const terminal = (response: object) => ({ type: "response.completed", response: { status: "completed", ...response } });
async function read(raw: object[]) {
  const stream = createResponsesToAnthropicStream();
  stream.end(raw.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
  let wire = "";
  for await (const chunk of stream) wire += chunk;
  const events = sseDataFrames(wire).map(s => JSON.parse(s));
  const stopped = new Set<number>();
  for (const e of events) {
    if (e.type === "content_block_stop") stopped.add(e.index);
    if (e.type === "content_block_delta") expect(stopped.has(e.index)).toBe(false);
  }
  return { events, text: events.filter(e => e.delta?.type === "text_delta").map(e => e.delta.text).join("") };
}

it.each([
  [done(full)], [item(full)], [], [{ type: "response.content_part.done", output_index: 0, content_index: 0, part: part(full) }]
].map(close => ({ close })))("fills a missing suffix from a matching final snapshot", async ({ close }) => {
  const { events, text } = await read([delta("The "), ...close, terminal({ output: [message(full)] })]);
  expect(text).toBe(full);
  expect(events.at(-1).type).toBe("message_stop");
});

it("signs completed summary parts even if the terminal response omits output", async () => {
  const { events } = await read([{ type: "response.reasoning_summary_text.delta", delta: "fir" },
    { type: "response.reasoning_summary_text.done", text: "first" }, terminal({})]);
  const json = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify({
    output: [{ type: "reasoning", summary: [{ text: "first" }] }]
  })), 200).toString());
  expect(events.flatMap(e => e.delta?.signature ?? [])).toEqual([json.content[0].signature]);
  expect(events.at(-1).type).toBe("message_stop");
});

it("reconciles indexed reasoning snapshots once before signing the complete summary", async () => {
  const reasoning = { type: "reasoning", encrypted_content: "opaque", summary: [{ text: "first." }, { text: "second." }] };
  const early = [{ type: "response.reasoning_summary_text.delta", delta: "fir" },
    { type: "response.reasoning_summary_text.delta", summary_index: 1, delta: "sec" }];
  const { events } = await read([...early, { type: "response.reasoning_summary_part.done", part: { text: "first." } },
    { type: "response.output_item.done", item: reasoning }, terminal({ output: [reasoning] })]);
  expect(events.flatMap(e => e.delta?.thinking ?? []).join("")).toBe("first.second.");
  const json = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify({ output: [reasoning] })), 200).toString());
  expect(events.flatMap(e => e.delta?.signature ?? [])).toEqual([json.content[0].signature]);
  const conflict = await read([...early, terminal({ output: [{ ...reasoning, summary: [{ text: "different" }] }] })]);
  expect(conflict.events.at(-1).type).toBe("error");
});

it.each([true, false])("text-only terminal matches JSON, prior prefix=%s", async streamed => {
  const response = { output: [], output_text: full };
  const { events, text } = await read([...(streamed ? [delta("The ", 3)] : []), terminal(response)]);
  const json = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify(response)), 200).toString());
  expect(text).toBe(json.content[0].text);
  expect(events.at(-1).type).toBe("message_stop");
});

it("does not repeat complete structured text or text already carried in separate blocks", async () => {
  const complete = await read([delta(full), done(full), item(full), terminal({ output: [message(full)], output_text: full })]);
  expect(complete.text).toBe(full);
  expect(complete.events.at(-1).type).toBe("message_stop");
  const aggregate = await read([delta("The "), delta("final ", 1), terminal({ output_text: full })]);
  expect(aggregate.text).toBe(full);
  expect(aggregate.events.at(-1).type).toBe("message_stop");
});

it.each([
  [delta("Wrong"), done(full)], [delta("The "), done("The "), item(full)], [delta("The "), done("The "), delta("late")],
  [delta("Wrong"), terminal({ output_text: full })]
].map(frames => ({ frames })))("cannot silently replace text or append to a closed block", async ({ frames }) => {
  const { events } = await read([...frames, terminal({ output: [] })]);
  expect(events.at(-1).type).toBe("error");
  expect(events.some(e => e.type === "message_stop")).toBe(false);
});

it("delivers the terminal suffix over a Messages HTTP stream", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([delta("The "), terminal({ output: [message(full)] })]
      .map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
  });
  const app = await startApp(upstream.url, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "openai_responses", api_key_env: ""
  } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 32, stream: true,
    messages: [{ role: "user", content: "hello" }] });
  const events = sseDataFrames(await response.text()).map(s => JSON.parse(s));
  expect(events.filter(e => e.delta?.type === "text_delta").map(e => e.delta.text)).toEqual(["The ", "final answer."]);
  expect(events.at(-1).type).toBe("message_stop");
});
