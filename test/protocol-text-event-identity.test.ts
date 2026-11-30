import { isRecord } from "../src/shared/records.js";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createAnthropicToResponsesStream, createChatToResponsesStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

function event(value: unknown) { return `data: ${JSON.stringify(value)}\n\n`; }
function chat(delta: Record<string, unknown>, finish: string | null = null) {
  return event({ id: "chat_synthetic", model: "synthetic", choices: [{ index: 0, delta, finish_reason: finish }] });
}
function source(protocol: "chat" | "anthropic"): string {
  return protocol === "chat"
    ? chat({ role: "assistant", content: "Synthetic text." }) + chat({}, "stop") + "data: [DONE]\n\n"
    : [
      { type: "message_start", message: { id: "msg_synthetic", model: "synthetic", usage: { input_tokens: 4, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Synthetic text." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" }
    ].map(event).join("");
}
async function convert(wire: string, transform = createChatToResponsesStream()) {
  Readable.from([wire]).pipe(transform);
  const chunks: Buffer[] = [];
  for await (const chunk of transform) chunks.push(Buffer.from(chunk));
  return sseDataFrames(Buffer.concat(chunks).toString()).map(value => JSON.parse(value));
}

describe("Responses text event identity", () => {
  function assertIdentity(events: Record<string, unknown>[]) {
    const added = events.find(value => value.type === "response.output_item.added" && isRecord(value.item) && value.item.type === "message");
    const itemId = isRecord(added?.item) ? added.item.id : undefined;
    expect(itemId).toEqual(expect.any(String));
    for (const type of ["response.content_part.added", "response.output_text.delta", "response.output_text.done", "response.content_part.done"]) {
      const actual = events.find(value => value.type === type);
      expect.soft(actual, type).toMatchObject({ item_id: itemId, output_index: added?.output_index, content_index: 0 });
    }
  }
  it.each(["chat", "anthropic"] as const)("direct %s conversion preserves the public item_id", async protocol => {
    assertIdentity(await convert(source(protocol), protocol === "chat" ? createChatToResponsesStream() : createAnthropicToResponsesStream()));
  });
  it.each(["chat", "anthropic"] as const)("HTTP %s conversion preserves the public item_id", async protocol => {
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(source(protocol));
    });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: protocol === "chat" ? "openai_chat" : "anthropic_messages" } });
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Hello", stream: true });
    expect(response.status).toBe(200);
    assertIdentity(sseDataFrames(await response.text()).map(value => JSON.parse(value)));
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(log.stream_outcome).toBe("success");
  });
});
