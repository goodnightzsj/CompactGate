import { expect, it } from "vitest";
import { anthropicRequestToResponses, anthropicRequestToChat, responsesRequestToChat, responsesRequestToAnthropic } from "../src/server/protocol-conversion.js";
import { captureBody, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";
const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

it.each([
  { from: "messages", to: "openai_responses" },
  { from: "messages", to: "openai_chat" },
  { from: "responses", to: "openai_chat" },
  { from: "responses", to: "anthropic_messages" }
] as const)("rejects invalid hard caps before outbound requests: $from -> $to", async ({ from, to }) => {
  const requests: Record<string, unknown>[] = [];
  const upstream = await startUpstream(async (req, res) => {
    requests.push(JSON.parse((await captureBody(req)).toString()));
    writeJsonResponse(res, to === "openai_chat"
      ? { model: "fixture", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }
      : to === "anthropic_messages" ? { type: "message", role: "assistant", model: "fixture", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }
      : { model: "fixture", status: "completed", output: [message("ok")] });
  });
  const app = await startApp(upstream.url, undefined, {
    primary: { upstream_protocol: to },
    claude: { primary: { upstream_protocol: to, base_url: upstream.url, api_key: "synthetic", api_key_env: "" } }
  });
  const path = from === "messages" ? "/anthropic/v1/messages" : "/v1/responses";
  const field = from === "messages" ? "max_tokens" : "max_output_tokens";
  const body = from === "messages" ? { model: "fixture", messages: [{ role: "user", content: "hi" }] }
    : { model: "fixture", input: "hi" };
  const valid = await postJson(app.url, path, { ...body, [field]: 17 });
  await valid.text();
  expect(valid.status).toBe(200);
  expect(requests[0][to === "openai_chat" ? "max_completion_tokens" : to === "anthropic_messages" ? "max_tokens" : "max_output_tokens"]).toBe(17);
  const before = requests.length;
  for (const value of [0, -1, 1.5, "17", false, [], {}]) {
    const response = await postJson(app.url, path, { ...body, [field]: value });
    await response.text();
    expect.soft(response.status, `${field}=${JSON.stringify(value)}`).toBe(400);
  }
  expect.soft(requests.length - before, `unexpected outbound caps: ${JSON.stringify(requests.slice(before))}`).toBe(0);
});

it.each([null, undefined])("keeps omitted/null caps compatible (%s)", limit => {
  const messages = Buffer.from(JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "hi" }], max_tokens: limit }));
  const responses = Buffer.from(JSON.stringify({ model: "fixture", input: "hi", max_output_tokens: limit }));
  expect(JSON.parse(anthropicRequestToResponses(messages).toString()).max_output_tokens).toBeUndefined();
  expect(JSON.parse(anthropicRequestToChat(messages).toString()).max_completion_tokens).toBeUndefined();
  expect(JSON.parse(responsesRequestToChat(responses).toString()).max_completion_tokens).toBeUndefined();
  expect(JSON.parse(responsesRequestToAnthropic(responses).toString()).max_tokens).toBe(8192);
});

it("does not apply a generation-only cap to token counting", () => {
  const input = Buffer.from(JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "hi" }], max_tokens: 0 }));
  const counted = JSON.parse(anthropicRequestToResponses(input, { countTokens: true }).toString());
  expect(counted.max_output_tokens).toBeUndefined();
  expect(counted.input).toHaveLength(1);
});
