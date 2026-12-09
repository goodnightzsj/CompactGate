import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { UpstreamProtocol } from "../src/shared/types.js";
import { ProtocolConversionError } from "../src/server/protocol-conversion.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import type { BufferedUpstreamResult } from "../src/server/upstream-client.js";
import { createAnthropicStreamObserver, createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { encodeSearchResponse, readSearchResponse } from "../src/server/web-search-wire.js";

const text = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Source: https://example.test/article", annotations: [] }] };
const responses = { id: "resp_fixture", object: "response", model: "fixture", status: "completed", output: [text],
  usage: { input_tokens: 12, output_tokens: 9, total_tokens: 21, input_tokens_details: { cached_tokens: 4 } } };
const message = { id: "msg_fixture", type: "message", role: "assistant", model: "fixture",
  content: [{ type: "text", text: "Source: https://example.test/article" }], stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 8, output_tokens: 9, cache_read_input_tokens: 4 } };
const chat = { id: "chat_fixture", object: "chat.completion", model: "fixture", choices: [
  { index: 0, message: { role: "assistant", content: "Source: https://example.test/article" }, finish_reason: "stop" }
], usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21, prompt_tokens_details: { cached_tokens: 4 } } };
const wire = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const events = (body: Buffer) => sseDataFrames(body.toString()).map(value => JSON.parse(value));

function result(value: unknown, overrides: Partial<BufferedUpstreamResult> = {}): BufferedUpstreamResult {
  return { status: 200, responseBody: Buffer.from(JSON.stringify(value)), responseHeaders: { "content-type": "application/json" },
    responseBodyTruncated: false, errorSummary: null, firstTokenMs: 1, streamSummary: null, clientDisconnectPhase: "none", ...overrides };
}

async function streamed(body: Buffer | string, protocol: UpstreamProtocol = "openai_responses"): Promise<BufferedUpstreamResult> {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const headers = { "content-type": "text/event-stream" };
  const observer = protocol === "anthropic_messages" ? createAnthropicStreamObserver(headers)! :
    createOpenAiStreamObserver(headers, { sourceStreamProtocol: "codex" })!;
  observer.observe(bytes);
  return result({}, { responseBody: bytes, responseHeaders: headers, streamSummary: await observer.finish() });
}

describe("search fallback buffered response boundaries", () => {
  it.each([
    ["openai_responses", responses], ["anthropic_messages", message], ["openai_chat", chat]
  ] as const)("preserves complete %s JSON", (protocol, response) => {
    expect(readSearchResponse(result(response), protocol)).toEqual(response);
  });

  it("decodes compressed JSON without retaining transport headers", () => {
    const body = gzipSync(JSON.stringify(responses));
    expect(readSearchResponse(result({}, { responseBody: body, responseHeaders: {
      "content-type": "application/json", "content-encoding": "gzip"
    } }), "openai_responses")).toEqual(responses);
    expect(encodeSearchResponse(responses, "openai_responses", "openai_responses", false).headers)
      .toEqual({ "content-type": "application/json; charset=utf-8" });
  });

  it.each([
    { status: 400 }, { errorSummary: "failed" }, { responseBodyTruncated: true }, { clientDisconnectPhase: "before_terminal" as const }
  ])("does not process unsuccessful or partial buffered responses: %j", flags => {
    expect(() => readSearchResponse(result(responses, flags), "openai_responses")).toThrow(ProtocolConversionError);
  });

  it.each(["failed", "incomplete", "in_progress", "queued", "cancelled"])("rejects Responses status %s", status => {
    expect(() => readSearchResponse(result({ ...responses, status }), "openai_responses")).toThrow(ProtocolConversionError);
  });

  it.each(["max_tokens", "pause_turn", null])("rejects incomplete Anthropic stop_reason %s", stop_reason => {
    expect(() => readSearchResponse(result({ ...message, stop_reason }), "anthropic_messages")).toThrow(ProtocolConversionError);
  });

  it.each(["length", "content_filter", null])("rejects incomplete Chat finish_reason %s", finish_reason => {
    expect(() => readSearchResponse(result({ ...chat, choices: [{ ...chat.choices[0], finish_reason }] }), "openai_chat"))
      .toThrow(ProtocolConversionError);
  });

  it("requires Codex done events to pass through the OAuth adapter before reading Responses", async () => {
    const source = await streamed(wire([
      { type: "response.created", response: { id: "resp_fixture", model: "fixture", status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item: text },
      { type: "response.done", response: { id: "resp_fixture", output: [], usage: responses.usage } }
    ]));
    expect(() => readSearchResponse(source, "openai_responses")).toThrow(ProtocolConversionError);
  });

  it.each(["no-terminal", "changed-output", "changed-id", "failed", "invalid-json"])("rejects inconsistent Responses SSE: %s", async kind => {
    const first = { type: "response.output_item.done", output_index: 0, item: text };
    const terminal = { type: "response.completed", response: responses };
    const source = wire([first, ...(kind === "no-terminal" ? [] : [terminal]),
      ...(kind === "changed-output" ? [{ ...terminal, response: { ...responses, output: [] } }] : []),
      ...(kind === "changed-id" ? [{ ...terminal, response: { ...responses, id: "resp_other" } }] : []),
      ...(kind === "failed" ? [{ type: "response.failed", response: { status: "failed", error: { message: "fixture failure" } } }] : [])
    ]) + (kind === "invalid-json" ? "data: {\n\n" : "");
    const awaitedResult = await streamed(source);
    expect(() => readSearchResponse(awaitedResult, "openai_responses")).toThrow(ProtocolConversionError);
  });
});

describe("search fallback final wire fidelity", () => {
  it.each([false, true])("preserves Responses text, refusal, reasoning and client calls with stream=%s", async stream => {
    const output = [
      { id: "reasoning_fixture", type: "reasoning", summary: [{ type: "summary_text", text: "Searching sources." }], encrypted_content: "real-opaque-state" },
      text,
      { id: "msg_refusal", type: "message", role: "assistant", content: [{ type: "refusal", refusal: "Cannot comply." }] },
      { id: "function_fixture", type: "function_call", call_id: "call_fixture", name: "read_file", arguments: "{\"path\":\"README.md\"}" },
      { id: "custom_fixture", type: "custom_tool_call", call_id: "custom_fixture", name: "patch_file", input: "" }
    ];
    const source = { ...responses, output };
    const encoded = encodeSearchResponse(source, "openai_responses", "openai_responses", stream);
    const decoded = readSearchResponse(stream ? await streamed(encoded.body) : result(source, { responseBody: encoded.body }), "openai_responses");
    expect(decoded).toEqual(source);
    if (stream) {
      const parsed = events(encoded.body);
      expect(parsed.map(event => event.sequence_number)).toEqual(parsed.map((_, i) => i));
      expect(parsed.some(event => event.type === "response.custom_tool_call_input.done" && event.input === "")).toBe(true);
      expect(parsed.at(-1).response.usage).toEqual(responses.usage);
    }
  });

  it.each([false, true])("preserves Anthropic signatures, citations and client tools with stream=%s", async stream => {
    const source = { ...message, stop_reason: "tool_use", content: [
      { type: "thinking", thinking: "Searching sources.", signature: "upstream-signature" },
      { type: "redacted_thinking", data: "upstream-redacted-state" },
      { type: "text", text: "Source.", citations: [{ type: "web_search_result_location", url: "https://example.test", title: "Source", cited_text: "Source." }] },
      { type: "tool_use", id: "call_fixture", name: "read_file", input: { path: "README.md" } }
    ] };
    const encoded = encodeSearchResponse(source, "anthropic_messages", "anthropic_messages", stream);
    const decoded = readSearchResponse(stream ? await streamed(encoded.body, "anthropic_messages") :
      result(source, { responseBody: encoded.body }), "anthropic_messages");
    expect(decoded).toEqual(source);
    expect(JSON.stringify(decoded)).not.toContain("encrypted_content");
  });

  it.each(["openai_responses", "anthropic_messages", "openai_chat"] as const)("reuses %s conversion for both clients and wire modes", async protocol => {
    const source = protocol === "openai_responses" ? responses : protocol === "anthropic_messages" ? message : chat;
    for (const client of ["openai_responses", "anthropic_messages"] as const) for (const stream of [false, true]) {
      const encoded = encodeSearchResponse(source, protocol, client, stream);
      const decoded = readSearchResponse(stream ? await streamed(encoded.body, client) : result({}, { responseBody: encoded.body }), client);
      expect(JSON.stringify(client === "openai_responses" ? decoded.output : decoded.content)).toContain("https://example.test/article");
      expect(decoded.usage).toEqual(client === "openai_responses" ? responses.usage
        : protocol === client ? message.usage : { ...message.usage, total_tokens: 21 });
    }
  });

  it("retains the refusal terminal when translating Anthropic to Responses", () => {
    const encoded = encodeSearchResponse({ ...message, stop_reason: "refusal" }, "anthropic_messages", "openai_responses", true);
    expect(events(encoded.body).at(-1)).toMatchObject({ type: "response.incomplete", response: {
      status: "incomplete", incomplete_details: { reason: "content_filter" }
    } });
  });

  it("does not invent token counts when upstream omitted usage", () => {
    const { usage: _usage, ...withoutUsage } = responses;
    for (const client of ["openai_responses", "anthropic_messages"] as const) for (const stream of [false, true]) {
      const encoded = encodeSearchResponse(withoutUsage, "openai_responses", client, stream);
      expect(encoded.body.toString()).not.toContain("input_tokens");
      expect(encoded.body.toString()).not.toContain("output_tokens");
    }
  });

  it("keeps known cache writes in prompt totals when another round omits its cache counters", () => {
    const encoded = encodeSearchResponse(message, "anthropic_messages", "openai_responses", false, [
      { input_tokens: 2, output_tokens: 3, cache_creation_input_tokens: 10 }, { input_tokens: 2, output_tokens: 3 }
    ]);
    expect(JSON.parse(encoded.body.toString()).usage).toEqual({ input_tokens: 14, output_tokens: 6, total_tokens: 20 });
  });

  it("converts inclusive Responses prompts before summing fresh Messages input", () => {
    const encoded = encodeSearchResponse(responses, "openai_responses", "anthropic_messages", false, [
      { input_tokens: 10, output_tokens: 3, input_tokens_details: { cached_tokens: 6 } }, { input_tokens: 10, output_tokens: 3 }
    ]);
    expect(JSON.parse(encoded.body.toString()).usage).toEqual({ input_tokens: 14, output_tokens: 6, total_tokens: 26 });
  });

  it.each([
    ["openai_responses", { ...responses, usage: { input_tokens: 12 } }],
    ["anthropic_messages", { ...message, usage: { input_tokens: 12 } }],
    ["openai_chat", { ...chat, usage: { prompt_tokens: 12 } }]
  ] as const)("does not zero-fill partial %s usage during conversion", (protocol, source) => {
    const client = protocol === "anthropic_messages" ? "openai_responses" : "anthropic_messages";
    const encoded = encodeSearchResponse(source, protocol, client, false);
    expect(JSON.parse(encoded.body.toString()).usage).toEqual({ input_tokens: 12 });
  });

  it("rejects streaming Chat output instead of silently discarding deltas", async () => {
    const source = await streamed(wire([{ choices: [{ index: 0, delta: { content: "Answer" }, finish_reason: "stop" }] }]) + "data: [DONE]\n\n", "openai_chat");
    expect(() => readSearchResponse(source, "openai_chat")).toThrow(ProtocolConversionError);
  });

  it.each(["openai_responses", "anthropic_messages"] as const)("rejects unsupported %s blocks instead of dropping them", protocol => {
    const source = protocol === "openai_responses" ? { ...responses, output: [{ type: "unknown_tool", value: "do not drop" }] } :
      { ...message, content: [{ type: "unknown_tool", value: "do not drop" }] };
    expect(() => encodeSearchResponse(source, protocol, "openai_responses", false)).toThrow(ProtocolConversionError);
  });
});

describe("Anthropic SSE reconstruction", () => {
  const start = { type: "message_start", message: { ...message, content: [], stop_reason: null,
    usage: { input_tokens: 8, cache_creation: { ephemeral_5m_input_tokens: 2 } } } };
  const block = { type: "content_block_start", index: 0, content_block: { type: "text", text: "Source" } };
  const delta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "." } };
  const stop = { type: "content_block_stop", index: 0 };
  const usage = { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 9, cache_creation: { ephemeral_1h_input_tokens: 3 } } };
  const done = { type: "message_stop" };

  it("merges cumulative usage metadata without zero filling", async () => {
    const decoded = readSearchResponse(await streamed(wire([start, block, delta, stop, usage, done]), "anthropic_messages"), "anthropic_messages");
    expect(decoded).toMatchObject({ content: [{ type: "text", text: "Source." }], usage: {
      input_tokens: 8, output_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 }
    } });
  });

  it.each([
    [block, delta, stop, usage, done], [start, block, delta, usage, done], [start, block, delta, stop, usage],
    [start, block, delta, stop, usage, done, block], [start, block, block, stop, usage, done],
    [start, { ...block, index: 2 }, stop, usage, done], [start, block, stop, delta, usage, done],
    [start, block, { ...delta, delta: { type: "unknown_delta", text: "." } }, stop, usage, done],
    [start, block, delta, stop, usage, { type: "error", error: { message: "fixture failure" } }, done]
  ])("rejects malformed or incomplete event order %#", async (...source) => {
    const response = await streamed(wire(source), "anthropic_messages");
    expect(() => readSearchResponse(response, "anthropic_messages")).toThrow(ProtocolConversionError);
  });

  it("rejects invalid streamed tool input before executing a search", async () => {
    const source = await streamed(wire([start,
      { ...block, content_block: { type: "tool_use", id: "call_fixture", name: "search", input: {} } },
      { ...delta, delta: { type: "input_json_delta", partial_json: "{bad}" } }, stop, { ...usage, delta: { stop_reason: "tool_use" } }, done
    ]), "anthropic_messages");
    expect(() => readSearchResponse(source, "anthropic_messages")).toThrow(ProtocolConversionError);
  });

  it.each([
    { input: { query: "initial", scope: "keep" }, part: '{"query":"replacement"}', valid: false },
    { input: {}, part: '{"query":"replacement"}', valid: true },
    { input: { query: "initial", scope: "keep" }, part: undefined, valid: true },
    { input: { query: "initial", scope: "keep" }, part: "", valid: true },
    { input: { query: "initial", scope: "keep" }, part: " \n", valid: true }
  ])("preserves starting tool input instead of replacing it with deltas: %j", async ({ input, part, valid }) => {
    const source = await streamed(wire([start,
      { ...block, content_block: { type: "tool_use", id: "call_fixture", name: "search", input } },
      ...(part === undefined ? [] : [{ ...delta, delta: { type: "input_json_delta", partial_json: part } }]),
      stop, { ...usage, delta: { stop_reason: "tool_use" } }, done
    ]), "anthropic_messages");
    if (!valid) expect(() => readSearchResponse(source, "anthropic_messages")).toThrow(ProtocolConversionError);
    else expect(readSearchResponse(source, "anthropic_messages").content).toEqual([
      { type: "tool_use", id: "call_fixture", name: "search", input: Object.keys(input).length ? input : { query: "replacement" } }
    ]);
  });
});
