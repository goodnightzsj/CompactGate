import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { anthropicRequestToChat, anthropicRequestToResponses, encodeCompactGateState, responsesRequestToChat } from "../src/server/protocol-conversion.js";
import { createChatToResponsesStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const tool = (index: number) => ({ index, id: `call_${index}`, type: "function", function: { name: `read_${index}`, arguments: "{}" } });
const text = "I will check both sources.";
const cases = (["responses", "messages"] as const).flatMap(client => [false, true].flatMap(toolFirst =>
  (client === "messages" ? [false, true] : [false]).map(splitMessages => ({ client, toolFirst, splitMessages }))));

async function requestBody(client: "responses" | "messages", toolFirst: boolean, splitMessages: boolean) {
  if (client === "messages") {
    const blocks: Array<Record<string, unknown>> = [0, 1].map(index => ({ type: "tool_use", id: `call_${index}`, name: `read_${index}`, input: {} }));
    blocks.splice(toolFirst ? 1 : 0, 0, { type: "text", text });
    return { model: "synthetic", max_tokens: 32, messages: [
      { role: "user", content: "Check both sources." },
      ...(splitMessages ? blocks.map(block => ({ role: "assistant", content: [block] })) : [{ role: "assistant", content: blocks }]),
      { role: "user", content: [0, 1].map(index => ({ type: "tool_result", tool_use_id: `call_${index}`, content: `result_${index}` })) }
    ] };
  }
  const deltas = [{ tool_calls: [tool(0)] }, { content: text }, { tool_calls: [tool(1)] }];
  if (!toolFirst) [deltas[0], deltas[1]] = [deltas[1], deltas[0]];
  const wire = [...deltas.map(delta => ({ id: "chat_synthetic", model: "synthetic", choices: [{ index: 0, delta, finish_reason: null }] })),
    { id: "chat_synthetic", model: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
  ].map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n";
  const transform = createChatToResponsesStream();
  Readable.from([wire]).pipe(transform);
  const chunks: Buffer[] = [];
  for await (const chunk of transform) chunks.push(Buffer.from(chunk));
  const output = sseDataFrames(Buffer.concat(chunks).toString()).map(value => JSON.parse(value))
    .find(event => event.type === "response.completed").response.output;
  expect(output.filter((item: { type: string }) => item.type === "function_call")).toHaveLength(2);
  return { model: "synthetic", input: [
    { role: "user", content: "Check both sources." }, ...output,
    ...[0, 1].map(index => ({ type: "function_call_output", call_id: `call_${index}`, output: `result_${index}` }))
  ] };
}

function expectSingleAssistantTurn(body: { messages: Array<Record<string, unknown>> }) {
  expect(body.messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "tool"]);
  expect(body.messages[1]).toMatchObject({ role: "assistant", content: text, tool_calls: [
    { id: "call_0", type: "function", function: { name: "read_0", arguments: "{}" } },
    { id: "call_1", type: "function", function: { name: "read_1", arguments: "{}" } }
  ] });
  expect(body.messages.slice(2).map(message => message.tool_call_id)).toEqual(["call_0", "call_1"]);
}

it.each(cases)("direct $client toolFirst=$toolFirst split=$splitMessages keeps one assistant turn", async ({ client, toolFirst, splitMessages }) => {
  const source = Buffer.from(JSON.stringify(await requestBody(client, toolFirst, splitMessages)));
  const converted = client === "responses" ? responsesRequestToChat(source) : anthropicRequestToChat(source);
  expectSingleAssistantTurn(JSON.parse(converted.toString()));
});

it.each(cases)("HTTP $client toolFirst=$toolFirst split=$splitMessages keeps one assistant turn", async ({ client, toolFirst, splitMessages }) => {
  let captured: { messages: Array<Record<string, unknown>> } | undefined;
  const upstream = await startUpstream(async (req, res) => {
    captured = JSON.parse((await captureBody(req)).toString());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "chat_answer", model: "synthetic", choices: [{ index: 0,
      message: { role: "assistant", content: "Both checked." }, finish_reason: "stop" }] }));
  });
  const route = { base_url: upstream.url, api_key: "synthetic", upstream_protocol: "openai_chat" as const };
  const app = await startApp(undefined, undefined, { primary: route, claude: { primary: route } });
  const response = await postJson(app.url, client === "responses" ? "/v1/responses" : "/anthropic/v1/messages",
    await requestBody(client, toolFirst, splitMessages));
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("Both checked.");
  expect(captured).toBeDefined();
  expectSingleAssistantTurn(captured!);
});

it("combines consecutive Messages assistant messages into one logical turn", () => {
  const converted = JSON.parse(anthropicRequestToChat(Buffer.from(JSON.stringify({
    model: "synthetic", max_tokens: 32, system: "System instruction", messages: [
      { role: "assistant", content: [{ type: "text", text: "First" }, { type: "tool_use", id: "call_0", name: "read_0", input: {} }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read_1", input: {} }, { type: "text", text: "Second" }] },
      { role: "assistant", content: "Third" }
    ]
  }))).toString());
  expect(converted.messages).toEqual([
    { role: "system", content: "System instruction" },
    { role: "assistant", content: "FirstSecondThird", tool_calls: [
      { id: "call_0", type: "function", function: { name: "read_0", arguments: "{}" } },
      { id: "call_1", type: "function", function: { name: "read_1", arguments: "{}" } }
    ] }
  ]);
});

it.each(["user", "system"])("does not merge Messages assistant turns across an empty %s turn", role => {
  const messages = [
    { role: "assistant", content: "Before" }, { role, content: [] }, { role: "assistant", content: "After" }
  ];
  const result = JSON.parse(anthropicRequestToChat(Buffer.from(JSON.stringify({ model: "synthetic", max_tokens: 32, messages }))).toString());
  expect(result.messages).toEqual([messages[0], messages[2]]);
});

it("combines consecutive user content without losing image order or crossing system turns", () => {
  const image = { type: "image", source: { type: "url", url: "https://example.org/synthetic.png" } };
  const messages = [
    { role: "user", content: "Before" }, { role: "user", content: [image, { type: "text", text: "After" }] },
    { role: "system", content: "Hook" }, { role: "user", content: "Next" }
  ];
  const result = JSON.parse(anthropicRequestToChat(Buffer.from(JSON.stringify({ model: "synthetic", max_tokens: 32, messages }))).toString());
  expect(result.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "Before" }, { type: "image_url", image_url: { url: image.source.url } }, { type: "text", text: "After" }] },
    messages[2], messages[3]
  ]);
});

it.each(["user", "system", "developer", "tool"])("preserves an empty %s boundary between Responses assistant turns", role => {
  const converted = JSON.parse(responsesRequestToChat(Buffer.from(JSON.stringify({
    model: "synthetic", input: [
      { type: "function_call", call_id: "call_0", name: "read_0", arguments: "{}" },
      role === "tool" ? { type: "function_call_output", call_id: "call_0", output: "" } : { role, content: "" },
      { role: "assistant", content: "Second" },
      { type: "function_call", call_id: "call_1", name: "read_1", arguments: "{}" }
    ]
  }))).toString());
  expect(converted.messages.map((message: { role: string }) => message.role)).toEqual(["assistant", role, "assistant"]);
  expect(converted.messages[0].tool_calls.map((call: { id: string }) => call.id)).toEqual(["call_0"]);
  expect(converted.messages[2]).toMatchObject({ content: "Second", tool_calls: [{ id: "call_1" }] });
});

it("preserves content order and refusal blocks around function and custom tool calls", () => {
  const converted = JSON.parse(responsesRequestToChat(Buffer.from(JSON.stringify({
    model: "synthetic", input: [
      { role: "assistant", content: "Before" },
      { type: "function_call", call_id: "call_0", name: "read_0", arguments: "{}" },
      { role: "assistant", content: "Middle" },
      { role: "assistant", content: [{ type: "refusal", refusal: "Cannot do that" }, { type: "output_text", text: "Alternative" }] },
      { type: "custom_tool_call", call_id: "call_1", name: "read_1", input: "freeform" },
      { role: "assistant", content: "After" },
      { type: "function_call_output", call_id: "call_0", output: "Result 0" },
      { type: "custom_tool_call_output", call_id: "call_1", output: "Result 1" }
    ]
  }))).toString());
  expect(converted.messages).toEqual([
    { role: "assistant", content: [
      { type: "text", text: "BeforeMiddle" },
      { type: "refusal", refusal: "Cannot do that" },
      { type: "text", text: "Alternative" },
      { type: "text", text: "After" }
    ], tool_calls: [
      { id: "call_0", type: "function", function: { name: "read_0", arguments: "{}" } },
      { id: "call_1", type: "function", function: { name: "read_1", arguments: "freeform" } }
    ] },
    { role: "tool", tool_call_id: "call_0", content: "Result 0" },
    { role: "tool", tool_call_id: "call_1", content: "Result 1" }
  ]);
});

it("keeps thinking-separated content in its original Messages turn without changing Responses output", () => {
  const signature = encodeCompactGateState({ kind: "openai_reasoning", encrypted_content: "synthetic-state" });
  const source = Buffer.from(JSON.stringify({ model: "synthetic", max_tokens: 32, messages: [
    { role: "assistant", content: [
      { type: "text", text: "A" },
      { type: "thinking", thinking: "Plan", signature },
      { type: "text", text: "B" },
      { type: "tool_use", id: "call_0", name: "read_0", input: {} },
      { type: "text", text: "C" },
      { type: "tool_use", id: "call_1", name: "read_1", input: {} }
    ] },
    { role: "assistant", content: [] },
    { role: "assistant", content: [{ type: "thinking", thinking: "Next", signature }] },
    { role: "assistant", content: "Next message" }
  ] }));
  const chat = JSON.parse(anthropicRequestToChat(source).toString());
  expect(chat.messages).toEqual([
    { role: "assistant", content: "ABCNext message", tool_calls: [
      { id: "call_0", type: "function", function: { name: "read_0", arguments: "{}" } },
      { id: "call_1", type: "function", function: { name: "read_1", arguments: "{}" } }
    ] }
  ]);
  expect(JSON.parse(anthropicRequestToResponses(source).toString())).toEqual({
    model: "synthetic", max_output_tokens: 32, input: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "A" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "Plan" }], encrypted_content: "synthetic-state" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "B" }] },
      { type: "function_call", call_id: "call_0", name: "read_0", arguments: "{}" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "C" }] },
      { type: "function_call", call_id: "call_1", name: "read_1", arguments: "{}" },
      { type: "reasoning", summary: [{ type: "summary_text", text: "Next" }], encrypted_content: "synthetic-state" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Next message" }] }
    ]
  });
});

it("preserves separate plain Responses assistant messages", () => {
  const messages = [{ role: "assistant", content: "First" }, { role: "assistant", content: "Second" }];
  const converted = JSON.parse(responsesRequestToChat(Buffer.from(JSON.stringify({ model: "synthetic", input: messages }))).toString());
  expect(converted.messages).toEqual(messages);
});
