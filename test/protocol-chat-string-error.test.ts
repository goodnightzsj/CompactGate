import { expect, it } from "vitest";
import { createChatToAnthropicResponseTransform, createChatToResponsesResponseTransform } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";

it.each([createChatToResponsesResponseTransform, createChatToAnthropicResponseTransform])("does not let [DONE] mask a Chat error", async convert => {
  for (const [frame, failed] of [
    ['data: {"error":"Synthetic failure"}', true],
    ['data: {"error":{"message":"Synthetic failure","type":"upstream_error"}}', true],
    ['data: {"type":"error","message":"Synthetic failure"}', true],
    ['event: error\ndata: {"message":"Synthetic failure"}', true],
    ['data: {"error":null}', false]
  ] as const) {
    const { stream } = convert(200, { "content-type": "text/event-stream" });
    stream.end('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n' +
      `${frame}\n\ndata: [DONE]\n\n`);
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const events = sseDataFrames(Buffer.concat(chunks).toString()).map(s => JSON.parse(s));
    const failure = events.filter(e => e.type === "error" || e.type === "response.failed");
    const success = events.filter(e => e.type === "message_stop" || e.type === "response.completed");
    expect(failure).toHaveLength(failed ? 1 : 0);
    expect(success).toHaveLength(failed ? 0 : 1);
    if (failed) expect(JSON.stringify(failure)).toContain("Synthetic failure");
  }
});
