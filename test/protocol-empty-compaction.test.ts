import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { anthropicMessageToResponsesCompaction, decodeCompactGateCompactionSummary } from "../src/server/protocol-conversion.js";
import { createAnthropicToResponsesCompactionStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

function wire(parts: string[]): string {
  return [
    { type: "message_start", message: { id: "msg_synthetic", model: "synthetic", usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "compaction", content: null } },
    ...parts.map(content => ({ type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "compaction" }, usage: { output_tokens: 3 } },
    { type: "message_stop" }
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

describe("empty compaction summary guard", () => {
  it.each([
    { label: "empty", parts: [], valid: false },
    { label: "whitespace-only", parts: [" ", "\n\t", "\n"], valid: false },
    { label: "readable with separators", parts: ["Plan", " ", "retained", "\n"], valid: true }
  ])("SSE $label", async ({ parts, valid }) => {
    const transform = createAnthropicToResponsesCompactionStream();
    Readable.from([wire(parts)]).pipe(transform);
    const chunks: Buffer[] = [];
    for await (const chunk of transform) chunks.push(Buffer.from(chunk));
    const events = sseDataFrames(Buffer.concat(chunks).toString()).map(value => JSON.parse(value));
    expect(events.filter(event => event.type === "response.completed")).toHaveLength(valid ? 1 : 0);
    expect(events.filter(event => event.type === "response.failed")).toHaveLength(valid ? 0 : 1);
    const item = events.find(event => event.type === "response.output_item.done")?.item;
    if (valid) expect(decodeCompactGateCompactionSummary(item?.encrypted_content)).toBe(parts.join(""));
    else expect(item).toBeUndefined();
  });

  it.each(["", " \n\t\n"])("JSON control rejects %j", summary => {
    expect(() => anthropicMessageToResponsesCompaction(Buffer.from(JSON.stringify({
      type: "message", stop_reason: "compaction", content: [{ type: "compaction", content: summary }]
    })), 200)).toThrow("readable compaction block");
  });

  it.each([false, true])("HTTP never returns unreplayable state remoteV2=%s", async remoteV2 => {
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(wire([" ", "\n\t", "\n"]));
    });
    const app = await startApp(upstream.url, upstream.url, {
      primary: { upstream_protocol: "anthropic_messages" },
      compact: { upstream_mode: "primary" }
    });
    const response = await postJson(app.url, remoteV2 ? "/v1/responses" : "/v1/responses/compact", {
      model: "synthetic", stream: true,
      input: remoteV2 ? [{ type: "compaction_trigger", content: [{ type: "input_text", text: "Summarize synthetic context." }] }] : "Synthetic context."
    });
    const events = sseDataFrames(await response.text()).map(value => JSON.parse(value));
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    const item = events.find(event => event.type === "response.output_item.done")?.item;
    expect.soft(events.filter(event => event.type === "response.failed")).toHaveLength(1);
    expect.soft(entry.stream_outcome).not.toBe("success");
    expect.soft(item).toBeUndefined();
  });
});
