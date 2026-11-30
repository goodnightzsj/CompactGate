import { expect, it } from "vitest";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";

it.each(["before", "after first delta", "after arguments.done", "only in terminal"])(
  "delivers each argument byte once when the identity arrives %s", async timing => {
    const args = '{"city":"A"}';
    const item = { id: "i", type: "function_call", name: "weather", call_id: "c", arguments: args };
    const identity = { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } };
    const events = [
      ...(timing === "before" ? [identity] : []),
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"city":' },
      ...(timing === "after first delta" ? [identity] : []),
      ...(timing !== "only in terminal" ? [
        { type: "response.function_call_arguments.done", output_index: 0, arguments: args },
        { type: "response.output_item.done", output_index: 0, item }
      ] : []),
      { type: "response.completed", response: { output: [item], status: "completed" } }
    ];
    const stream = createResponsesToAnthropicStream();
    stream.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    let wire = "";
    for await (const data of stream) wire += data;
    const output = sseDataFrames(wire).map(s => JSON.parse(s));
    const start = output.findIndex(e => e.type === "content_block_start");
    const stop = output.findIndex(e => e.type === "content_block_stop");
    expect(output[start].content_block).toMatchObject({ type: "tool_use", name: "weather", id: "c" });
    const parts = output.filter(e => e.type === "content_block_delta");
    expect(parts.map(e => e.delta.partial_json).join("")).toBe(args);
    expect(output.slice(start + 1, stop)).toEqual(parts);
    expect(output.at(-1).type).toBe("message_stop");
  }
);
