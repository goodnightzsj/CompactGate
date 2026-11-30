import { expect, it } from "vitest";
import { anthropicMessageToResponses, openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { postJson, startApp, startJsonUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each(["messages", "responses"])("rejects an HTTP 200 without a %s generation", async upstreamProtocol => {
  const upstream = await startJsonUpstream({ detail: "Not a generation" });
  const messages = upstreamProtocol === "messages";
  const app = await startApp(upstream.url, undefined, messages ? { primary: { upstream_protocol: "anthropic_messages" } }
    : { claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_responses" } } });
  const response = await postJson(app.url, messages ? "/v1/responses" : "/anthropic/v1/messages", messages
    ? { model: "fixture", input: "hi" } : { model: "fixture", max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
  expect((await response.json()).error.message).toContain("Not a generation");
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log.error_summary).toBeTruthy();
});

it("preserves empty output arrays, text-only Responses and upstream error envelopes", () => {
  const convert = (fn: typeof openAiResponseToAnthropic, value: object) =>
    JSON.parse(fn(Buffer.from(JSON.stringify(value)), 200).toString());
  expect(convert(anthropicMessageToResponses, { content: [] })).toMatchObject({ status: "completed", output: [] });
  expect(convert(openAiResponseToAnthropic, { output: [] })).toMatchObject({ type: "message", content: [] });
  expect(convert(openAiResponseToAnthropic, { output_text: "hi" }).content).toEqual([{ type: "text", text: "hi" }]);
  for (const fn of [anthropicMessageToResponses, openAiResponseToAnthropic]) {
    expect(convert(fn, { type: "error", error: { message: "original" } }).error.message).toBe("original");
  }
});
