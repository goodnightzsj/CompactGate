import { Readable, type Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { isRecord } from "../src/shared/records.js";
import { openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
async function collect(stream: Duplex, body: string): Promise<string> {
  Readable.from([Buffer.from(body)]).pipe(stream);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}
const customItem = (input: string) => ({
  id: "ctc_test", type: "custom_tool_call", call_id: "call_test", name: "synthetic_tool", input
});
const customResponse = (input: string) => ({
  id: "resp_test", object: "response", model: "synthetic", status: "completed", output: [customItem(input)]
});
function customSource(input: string): string {
  return [
    { type: "response.created", response: { ...customResponse(input), status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: customItem("") },
    ...(input ? [{ type: "response.custom_tool_call_input.delta", output_index: 0, item_id: "ctc_test", delta: input }] : []),
    { type: "response.custom_tool_call_input.done", output_index: 0, item_id: "ctc_test", input },
    { type: "response.output_item.done", output_index: 0, item: customItem(input) },
    { type: "response.completed", response: customResponse(input) }
  ].map((event, sequence_number) => frame({ ...event, sequence_number })).join("");
}
function toolInput(body: string): unknown {
  const events: Record<string, unknown>[] = sseDataFrames(body).map(value => JSON.parse(value));
  expect(events.some(event => event.type === "error")).toBe(false);
  expect(events.some(event => event.type === "message_stop")).toBe(true);
  const start = events.find(event => event.type === "content_block_start" &&
    isRecord(event.content_block) && event.content_block.type === "tool_use");
  if (!start || !isRecord(start.content_block)) throw new Error("Missing tool_use block.");
  const fragments = events.flatMap(event => event.type === "content_block_delta" && event.index === start.index &&
    isRecord(event.delta) && event.delta.type === "input_json_delta" && typeof event.delta.partial_json === "string"
    ? [event.delta.partial_json] : []);
  return fragments.length ? JSON.parse(fragments.join("")) : start.content_block.input;
}

describe("custom tool input fidelity", () => {
  it.each(["input", "item", "response"])("uses the full %s snapshot over buffered fragments", async closing => {
    for (const input of ["Rename the heading", ""]) {
      const source = [
        { type: "response.output_item.added", output_index: 0, item: customItem("") },
        { type: "response.custom_tool_call_input.delta", output_index: 0, delta: "Rename" },
        ...(closing === "input" ? [{ type: "response.custom_tool_call_input.done", output_index: 0, input }] : []),
        ...(closing === "response" ? [] : [{ type: "response.output_item.done", output_index: 0, item: customItem(input) }]),
        { type: "response.completed", response: customResponse(input) }
      ].map(frame).join("");
      expect(toolInput(await collect(createResponsesToAnthropicStream(), source))).toEqual({ input });
    }
  });

  it.each(["", "nonempty", " "])("keeps the JSON and SSE input identical for %j", async input => {
    const json = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify(customResponse(input))), 200).toString());
    expect(json.content[0].input).toEqual({ input });
    const actual = toolInput(await collect(createResponsesToAnthropicStream(), customSource(input)));
    expect(actual).toEqual(json.content[0].input);
  });

  it.each(["", "nonempty"].flatMap(input => [false, true].map(itemDone => ({ input, itemDone }))))(
    "recovers input=$input from itemDone=$itemDone without argument events", async ({ input, itemDone }) => {
      const source = (itemDone ? frame({ type: "response.output_item.done", output_index: 0, item: customItem(input) }) : "") +
        frame({ type: "response.completed", response: customResponse(input) });
      expect(toolInput(await collect(createResponsesToAnthropicStream(), source))).toEqual({ input });
    }
  );

  it("keeps an empty function call as an empty object", async () => {
    const source = frame({ type: "response.completed", response: {
      ...customResponse(""), output: [{ type: "function_call", call_id: "call_test", name: "synthetic_tool", arguments: "" }]
    } });
    expect(toolInput(await collect(createResponsesToAnthropicStream(), source))).toEqual({});
  });

  it.each(["", "nonempty"].flatMap(input => [false, true].map(stream => ({ input, stream }))))(
    "HTTP input=$input stream=$stream preserves the tool argument", async ({ input, stream }) => {
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
        res.end(stream ? customSource(input) : JSON.stringify(customResponse(input)));
      });
      const app = await startApp(undefined, undefined, { claude: { primary: {
        base_url: upstream.url, upstream_protocol: "openai_responses", api_key: "synthetic", model_override: "synthetic"
      } } });
      const response = await postJson(app.url, "/anthropic/v1/messages", {
        model: "synthetic", max_tokens: 100, stream, messages: [{ role: "user", content: "Run the synthetic tool." }]
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(stream ? toolInput(body) : JSON.parse(body).content[0].input).toEqual({ input });
    }
  );
});
