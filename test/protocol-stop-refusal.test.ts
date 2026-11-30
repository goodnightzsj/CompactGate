import { expect, it } from "vitest";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const cases = [
  { stop: "refusal", prefix: "Initial words", reason: "content_filter" },
  { stop: "refusal", prefix: "", reason: "content_filter" },
  { stop: "max_tokens", prefix: "Initial words", reason: "max_output_tokens" },
  { stop: "end_turn", prefix: "Initial words", reason: null }
];

it.each(cases.flatMap(c => [false, true].map(stream => ({ ...c, stream }))))(
  "preserves stop=$stop and prefix='$prefix' with stream=$stream", async ({ stop, prefix, reason, stream }) => {
    const message = { id: "msg_local", model: "synthetic", role: "assistant", type: "message", stop_reason: stop,
      content: prefix ? [{ type: "text", text: prefix }] : [] };
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      if (!stream) return res.end(JSON.stringify(message));
      res.end([
        { type: "message_start", message: { ...message, content: [], stop_reason: null } },
        ...(prefix ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: prefix } },
          { type: "content_block_stop", index: 0 }
        ] : []),
        { type: "message_delta", delta: { stop_reason: stop } }, { type: "message_stop" }
      ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } });
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello", stream });
    expect(response.status).toBe(200);
    const wire = await response.text();
    const events = stream ? sseDataFrames(wire).map(data => JSON.parse(data)) : [];
    const status = reason ? "incomplete" : "completed";
    if (stream) {
      expect(events.filter(e => ["response.incomplete", "response.completed", "response.failed"].includes(e.type))
        .map(e => e.type)).toEqual([`response.${status}`]);
      expect(events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("")).toBe(prefix);
    }
    const result = stream ? events.at(-1).response : JSON.parse(wire);
    expect(result.status).toBe(status);
    expect(result.incomplete_details ?? null).toEqual(reason ? { reason } : null);
    if (prefix) expect(result.output[0].content).toEqual([{ type: "output_text", text: prefix, annotations: [] }]);
    else expect(result.output).toEqual([]);
  }
);
