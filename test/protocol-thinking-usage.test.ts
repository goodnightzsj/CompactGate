import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  anthropicMessageToResponses, anthropicMessageToResponsesCompaction, anthropicUsageToResponses,
  openAiResponseToAnthropic, openAiUsageToAnthropic
} from "../src/server/protocol-conversion.js";
import {
  createAnthropicToResponsesCompactionStream, createAnthropicToResponsesStream, createResponsesToAnthropicStream
} from "../src/server/protocol-stream.js";
import { extractUsageFromJsonText } from "../src/server/usage-record.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const usage = (count: number) => ({ input_tokens: 11, output_tokens: 36, output_tokens_details: { thinking_tokens: count } });
const message = (compact: boolean, count: number) => ({
  id: "msg_thinking", type: "message", role: "assistant", model: "synthetic",
  content: [compact ? { type: "compaction", content: "Synthetic summary." } : { type: "text", text: "Synthetic answer." }],
  stop_reason: compact ? "compaction" : "end_turn", usage: usage(count)
});
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

function streamSource(compact: boolean, count: number): string {
  return [
    { type: "message_start", message: { ...message(compact, count), content: [], usage: { input_tokens: 11, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: compact ? { type: "compaction", content: "Synthetic summary." } : { type: "text", text: "" } },
    ...(compact ? [] : [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Synthetic answer." } }]),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: compact ? "compaction" : "end_turn" }, usage: usage(count) },
    { type: "message_stop" }
  ].map(frame).join("");
}

function finalResponse(wire: string) {
  return sseDataFrames(wire).map(value => JSON.parse(value)).find(value => value.type === "response.completed")?.response;
}

describe("canonical Anthropic thinking usage", () => {
  it.each([["whole", ""], ["pre", "fix"], ["", "later"]])("streams the initial public summary exactly once: %s + %s", async (start, delta) => {
    const stream = createAnthropicToResponsesStream();
    stream.end([{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: start } },
      ...(delta ? [{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: delta } }] : []),
      { type: "content_block_stop", index: 0 }, { type: "message_stop" }].map(frame).join(""));
    let wire = "";
    for await (const chunk of stream) wire += chunk;
    const events = sseDataFrames(wire).map(value => JSON.parse(value));
    expect(events.filter(e => e.type === "response.reasoning_summary_text.delta").map(e => e.delta)).toEqual([start, delta].filter(Boolean));
    expect(finalResponse(wire).output[0].summary[0].text).toBe(start + delta);
  });
  it("normalizes native usage and preserves the legacy conversion", () => {
    expect(extractUsageFromJsonText(JSON.stringify(message(false, 26))))
      .toMatchObject({ reasoningTokens: 26, outputTokens: 36, totalTokens: 47 });
    expect(anthropicUsageToResponses({ input_tokens: 11, output_tokens: 36, reasoning_tokens: 26 }))
      .toMatchObject({ output_tokens_details: { reasoning_tokens: 26 } });
  });

  it.each([false, true].flatMap(compact => [0, 26].map(count => ({ compact, count }))))(
    "JSON compact=$compact count=$count preserves the observed split", ({ compact, count }) => {
      const convert = compact ? anthropicMessageToResponsesCompaction : anthropicMessageToResponses;
      const response = JSON.parse(convert(Buffer.from(JSON.stringify(message(compact, count))), 200).toString());
      expect(response.usage).toEqual({
        input_tokens: 11, output_tokens: 36, total_tokens: 47, output_tokens_details: { reasoning_tokens: count }
      });
    }
  );

  it.each([false, true].flatMap(compact => [0, 26].map(count => ({ compact, count }))))(
    "SSE compact=$compact count=$count preserves the same split", async ({ compact, count }) => {
      const stream = Readable.from([streamSource(compact, count)])
        .pipe(compact ? createAnthropicToResponsesCompactionStream() : createAnthropicToResponsesStream());
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      expect(finalResponse(Buffer.concat(chunks).toString()).usage).toEqual({
        input_tokens: 11, output_tokens: 36, total_tokens: 47, output_tokens_details: { reasoning_tokens: count }
      });
    }
  );

  it.each([false, true].flatMap(compact => [false, true].map(stream => ({ compact, stream }))))(
    "HTTP compact=$compact stream=$stream delivers and logs the thinking split", async ({ compact, stream }) => {
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
        res.end(stream ? streamSource(compact, 26) : JSON.stringify(message(compact, 26)));
      });
      const app = compact
        ? await startApp(undefined, upstream.url, { compact: { upstream_protocol: "anthropic_messages", model_template: "{model}" } })
        : await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages", model_override: "synthetic" } });
      const response = await postJson(app.url, compact ? "/v1/responses/compact" : "/v1/responses", {
        model: "synthetic", input: "Synthetic input", stream
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      const delivered = stream ? finalResponse(text) : JSON.parse(text);
      expect(delivered.usage).toEqual({
        input_tokens: 11, output_tokens: 36, total_tokens: 47, output_tokens_details: { reasoning_tokens: 26 }
      });
      const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
      expect(entry).toMatchObject({ reasoning_tokens: 26, output_tokens: 36, total_tokens: 47 });
    }
  );

  it.each([undefined, null, -1, 1.5, NaN, Infinity])("does not invent a split for %s", count => {
    const value = { input_tokens: 11, output_tokens: 36, output_tokens_details: { thinking_tokens: count } };
    expect(anthropicUsageToResponses(value)).toEqual({ input_tokens: 11, output_tokens: 36, total_tokens: 47 });
    expect(anthropicUsageToResponses({ output_tokens_details: value.output_tokens_details })).toBeNull();
    expect(anthropicUsageToResponses({ ...value, reasoning_tokens: 3 }))
      .toMatchObject({ output_tokens_details: { reasoning_tokens: 3 } });
  });

  it("prefers the official field including zero and recognizes split-only usage", () => {
    expect(anthropicUsageToResponses({ ...usage(0), reasoning_tokens: 26 }))
      .toMatchObject({ output_tokens_details: { reasoning_tokens: 0 } });
    expect(anthropicUsageToResponses({ output_tokens_details: { thinking_tokens: 26 } }))
      .toEqual({ input_tokens: 0, output_tokens: 26, total_tokens: 26, output_tokens_details: { reasoning_tokens: 26 } });
    expect(anthropicUsageToResponses({ input_tokens: 11, output_tokens: 36, output_tokens_details: { thinking_tokens: "26" } }))
      .toMatchObject({ output_tokens_details: { reasoning_tokens: 26 } });
  });

  it.each([0, 26])("the reverse JSON and SSE directions emit canonical and legacy splits: %s", async count => {
    const response = {
      id: "resp_thinking", model: "synthetic", status: "completed", output: [],
      usage: { input_tokens: 11, output_tokens: 36, output_tokens_details: { reasoning_tokens: count } }
    };
    const expected = { input_tokens: 11, output_tokens: 36, reasoning_tokens: count, output_tokens_details: { thinking_tokens: count } };
    expect(openAiUsageToAnthropic(response.usage)).toEqual(expected);
    expect(JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify(response)), 200).toString()).usage).toEqual(expected);
    const stream = Readable.from([frame({ type: "response.completed", response })]).pipe(createResponsesToAnthropicStream());
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const events = sseDataFrames(Buffer.concat(chunks).toString()).map(value => JSON.parse(value));
    expect(events.find(event => event.type === "message_delta")?.usage).toEqual(expected);
  });
});
