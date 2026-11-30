import { Readable, type Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { createChatToResponsesStream, createChatToAnthropicResponseTransform } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const refusedText = "I cannot fulfill that request.";
const ordinaryText = "Synthetic ordinary answer.";
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const streamBody = (refused: boolean) => [
  frame({ id: "chatcmpl_synthetic", object: "chat.completion.chunk", created: 1, model: "synthetic", choices: [{ index: 0, delta: { role: "assistant", content: "", refusal: null }, finish_reason: null }] }),
  frame({ id: "chatcmpl_synthetic", object: "chat.completion.chunk", created: 1, model: "synthetic", choices: [{ index: 0, delta: refused ? { refusal: refusedText } : { content: ordinaryText }, finish_reason: null }] }),
  frame({ id: "chatcmpl_synthetic", object: "chat.completion.chunk", created: 1, model: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
  frame({ id: "chatcmpl_synthetic", object: "chat.completion.chunk", created: 1, model: "synthetic", choices: [], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } }),
  "data: [DONE]\n\n"
].join("");
const jsonBody = (refused: boolean) => JSON.stringify({
  id: "chatcmpl_synthetic", object: "chat.completion", created: 1, model: "synthetic",
  choices: [{ index: 0, message: { role: "assistant", content: refused ? null : ordinaryText, refusal: refused ? refusedText : null }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 }
});
async function collect(stream: Duplex, input: string): Promise<string> {
  Readable.from([Buffer.from(input)]).pipe(stream);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

describe("Chat refusal boundary", () => {
  it.each([false, true])("delivers mixed refusal fragments before completion, anthropic=%s", async anthropic => {
    const stream = anthropic ? createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream
      : createChatToResponsesStream();
    let output = "";
    stream.on("data", chunk => { output += chunk.toString(); });
    const ended = new Promise<void>((resolve, reject) => { stream.on("end", resolve); stream.on("error", reject); });
    const chunk = (delta: unknown, finish_reason: string | null = null) => frame({ id: "chat_mixed", model: "fixture",
      choices: [{ index: 0, delta, finish_reason }] });
    stream.write(chunk({ tool_calls: [{ index: 0, id: "call_one", type: "function", function: { name: "fixture", arguments: "{}" } }] }));
    stream.write(chunk({ refusal: "I cannot " }));
    await new Promise(resolve => setImmediate(resolve));
    expect(output).toContain("I cannot ");
    expect(output).not.toContain(anthropic ? "message_stop" : "response.completed");
    stream.write(chunk({ content: "An explanation.", refusal: "do that." }));
    stream.write(chunk({}, "stop"));
    stream.write(frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } }));
    stream.end("data: [DONE]\n\n");
    await ended;
    const events = sseDataFrames(output).map(data => JSON.parse(data));
    if (anthropic) {
      expect(events.filter(event => event.type === "content_block_start").map(event => event.index)).toEqual([0, 1, 2]);
      expect(events.filter(event => event.type === "content_block_delta" && event.delta.type === "text_delta")
        .map(event => event.delta.text)).toEqual(["I cannot ", "An explanation.", "do that."]);
      expect(events.find(event => event.type === "message_delta").usage).toMatchObject({ input_tokens: 10, output_tokens: 6 });
    } else {
      const completed = events.at(-1).response;
      expect(completed.usage).toMatchObject({ input_tokens: 10, output_tokens: 6, total_tokens: 16 });
      expect(completed.output).toHaveLength(2);
      expect(completed.output[1].content).toEqual([
        { type: "refusal", refusal: "I cannot do that." },
        { type: "output_text", text: "An explanation.", annotations: [] }
      ]);
      const deltas = events.filter(event => event.type === "response.refusal.delta");
      expect(deltas.map(event => [event.item_id, event.output_index, event.content_index])).toEqual([
        [completed.output[1].id, 1, 0], [completed.output[1].id, 1, 0]
      ]);
      expect(events.filter(event => event.type === "response.refusal.done")).toHaveLength(1);
    }
    expect(events.filter(event => event.type === (anthropic ? "message_stop" : "response.completed"))).toHaveLength(1);
  });
  it.each([false, true].flatMap(anthropic => [false, true].map(refused => ({ anthropic, refused }))))(
    "direct SSE anthropic=$anthropic refused=$refused retains the message", async ({ anthropic, refused }) => {
      const stream = anthropic
        ? createChatToAnthropicResponseTransform(200, { "content-type": "text/event-stream" }).stream
        : createChatToResponsesStream();
      const result = await collect(stream, streamBody(refused));
      expect(result).toContain(refused ? refusedText : ordinaryText);
      const events = sseDataFrames(result).map(data => JSON.parse(data));
      expect(events.at(-1).type).toBe(anthropic ? "message_stop" : "response.completed");
    }
  );

  it.each(["responses", "messages", "chat"].flatMap(client => [false, true].flatMap(stream => [false, true].map(refused => ({ client, stream, refused })))))
    ("HTTP client=$client stream=$stream refused=$refused retains a successful model refusal", async ({ client, stream, refused }) => {
      const source = stream ? streamBody(refused) : jsonBody(refused);
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
        res.end(source);
      });
      const app = await startApp(upstream.url, undefined, {
        primary: { upstream_protocol: "openai_chat" },
        claude: { primary: { base_url: upstream.url, api_key: "synthetic", upstream_protocol: "openai_chat" } }
      });
      const response = await postJson(app.url, client === "messages" ? "/anthropic/v1/messages" : client === "chat" ? "/v1/chat/completions" : "/v1/responses",
        client === "responses" ? { model: "synthetic", stream, input: "Synthetic request" }
          : { model: "synthetic", stream, max_tokens: 100, messages: [{ role: "user", content: "Synthetic request" }] });
      const result = await response.text().catch(error => `TRANSPORT_FAILURE: ${String(error)}`);
      expect.soft(response.status).toBe(200);
      expect.soft(result).toContain(refused ? refusedText : ordinaryText);
      if (client === "chat") expect.soft(result).toBe(source);
      const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
      expect.soft(log.error_summary).toBeNull();
      expect.soft(log.stream_outcome).toBe("success");
    });
});
