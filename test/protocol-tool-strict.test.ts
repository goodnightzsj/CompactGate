import { describe, expect, it } from "vitest";
import {
  anthropicRequestToChat, anthropicRequestToResponses,
  responsesRequestToAnthropic, responsesRequestToChat
} from "../src/server/protocol-conversion.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const schema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false };
const messages = [{ role: "user", content: "Use the fixture tool." }];
const chatSuccess = { id: "chatcmpl_fixture", model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: "Synthetic answer." }, finish_reason: "stop" }] };
const messageSuccess = { id: "msg_fixture", type: "message", role: "assistant", model: "fixture", content: [{ type: "text", text: "Synthetic answer." }], stop_reason: "end_turn" };

describe("Tool strictness remains an explicit caller constraint", () => {
  it.each([true, false])("Responses-to-Messages preserves strict=%s", strict => {
    const body = JSON.parse(responsesRequestToAnthropic(bytes({ model: "fixture", input: "hello", tools: [{ type: "function", name: "fixture", parameters: schema, strict }] })).toString());
    expect(body.tools[0].strict).toBe(strict);
    expect(body.tools[0].input_schema).toEqual(schema);
  });
  it.each([true, false])("Messages-to-Chat preserves strict=%s", strict => {
    const body = JSON.parse(anthropicRequestToChat(bytes({ model: "fixture", max_tokens: 100, messages, tools: [{ name: "fixture", input_schema: schema, strict }] })).toString());
    expect(body.tools[0].function.strict).toBe(strict);
  });
  it("Messages-to-Responses preserves an explicit opt-out of implicit strict normalization", () => {
    const body = JSON.parse(anthropicRequestToResponses(bytes({ model: "fixture", max_tokens: 100, messages, tools: [{ name: "fixture", input_schema: schema, strict: false }] })).toString());
    expect(body.tools[0].strict).toBe(false);
  });
  it.each([true, false])("Responses-to-Chat control preserves strict=%s", strict => {
    const body = JSON.parse(responsesRequestToChat(bytes({ model: "fixture", input: "hello", tools: [{ type: "function", name: "fixture", parameters: schema, strict }] })).toString());
    expect(body.tools[0].function.strict).toBe(strict);
  });
  it.each(["responses-to-messages", "messages-to-chat"])("HTTP %s carries strict to the actual upstream", async direction => {
    let sent: any;
    const upstream = await startUpstream(async (req, res) => {
      sent = JSON.parse((await captureBody(req)).toString());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(direction === "responses-to-messages" ? messageSuccess : chatSuccess));
    });
    const app = direction === "responses-to-messages"
      ? await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } })
      : await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_chat", api_key: "synthetic" } } });
    const response = await postJson(app.url, direction === "responses-to-messages" ? "/v1/responses" : "/anthropic/v1/messages",
      direction === "responses-to-messages"
        ? { model: "fixture", input: "hello", tools: [{ type: "function", name: "fixture", parameters: schema, strict: true }] }
        : { model: "fixture", max_tokens: 100, messages, tools: [{ name: "fixture", input_schema: schema, strict: true }] });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Synthetic answer.");
    expect(direction === "responses-to-messages" ? sent.tools[0].strict : sent.tools[0].function.strict).toBe(true);
  });
});

it.each([responsesRequestToAnthropic, responsesRequestToChat])("leaves omitted Responses strict unspecified in %s", convert => {
  const body = JSON.parse(convert(bytes({ model: "fixture", input: "hello", tools: [{ type: "function", name: "fixture", parameters: schema }] })).toString());
  expect(body.tools[0].function ?? body.tools[0]).not.toHaveProperty("strict");
});

it.each([anthropicRequestToResponses, anthropicRequestToChat])("preserves true/false/omitted Messages strict in %s", convert => {
  for (const strict of [true, false, undefined]) {
    const body = JSON.parse(convert(bytes({ model: "fixture", max_tokens: 100, messages,
      tools: [{ name: "fixture", input_schema: schema, strict }] })).toString());
    const tool = body.tools[0].function ?? body.tools[0];
    if (strict === undefined) expect(tool).not.toHaveProperty("strict");
    else expect(tool.strict).toBe(strict);
  }
});
