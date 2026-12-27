import { expect, it } from "vitest";
import {
  chatCompletionToAnthropic, chatCompletionToResponses, chatCompletionToResponsesCompaction,
  openAiInputTokensToAnthropic, openAiResponseToAnthropic
} from "../src/server/protocol-conversion.js";
import { createChatToResponsesCompactionResponseTransform } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { postJson, startApp, startJsonUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const errors = [undefined, null, "Synthetic generation failed", "", false, { message: "Synthetic generation failed" }];
for (const convert of [chatCompletionToResponses, chatCompletionToResponsesCompaction, chatCompletionToAnthropic,
  openAiInputTokensToAnthropic, openAiResponseToAnthropic]) it(`${convert.name} prioritizes an explicit error over partial output`, () => {
  const source = { type: "error", message: "Synthetic failure", input_tokens: 42, output_text: "Partial",
    choices: [{ index: 0, message: { role: "assistant", content: "Partial" }, finish_reason: "stop" }] };
  const output = JSON.parse(convert(Buffer.from(JSON.stringify(source)), 200).toString());
  expect(output.error?.message).toBe(source.message);
  expect(output).not.toHaveProperty("input_tokens");
  expect(output).not.toHaveProperty("output");
});

for (const client of ["responses", "messages", "count_tokens"] as const) {
  it.each(errors)(`preserves non-null JSON errors for ${client}: %j`, async error => {
    const counting = client === "count_tokens";
    const upstream = await startJsonUpstream({ id: "fixture", model: "fixture", error,
      ...(counting ? { input_tokens: 33 } : {
        choices: [{ index: 0, message: { role: "assistant", content: "Partial text" }, finish_reason: "stop" }]
      }) });
    const app = await startApp(upstream.url, undefined, {
      primary: { upstream_protocol: "openai_chat", api_key: "synthetic", api_key_env: "" },
      claude: { primary: { base_url: upstream.url, upstream_protocol: counting ? "openai_responses" : "openai_chat",
        api_key: "synthetic", api_key_env: "" } }
    });
    const response = await postJson(app.url, client === "responses" ? "/v1/responses"
      : `/anthropic/v1/messages${counting ? "/count_tokens" : ""}`, {
      model: "fixture", max_tokens: 128,
      ...(client === "responses" ? { input: "Hello" } : { messages: [{ role: "user", content: "Hello" }] })
    });
    expect(response.status).toBe(200);
    const output = await response.json();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    if (error == null) {
      expect(log.error_summary).toBeNull();
      if (counting) expect(output).toEqual({ input_tokens: 33 });
      else expect(client === "responses" ? output.status : output.stop_reason).toBe(client === "responses" ? "completed" : "end_turn");
    } else {
      expect(log.error_summary).not.toBeNull();
      expect.soft(output).toHaveProperty("error");
      expect.soft(output.error).not.toBeNull();
      expect.soft(output.status).not.toBe("completed");
      expect.soft(output.stop_reason).not.toBe("end_turn");
      if (client === "responses") expect.soft(output.error).toEqual(error);
      else expect.soft(output.type).toBe("error");
    }
  });
}

it.each([false, true].flatMap(stream => [false, true].map(summary => ({ stream, summary }))))(
  "keeps compact errors instead of synthesizing success (stream=$stream summary=$summary)", async ({ stream, summary }) => {
  const source = { error: "Synthetic compaction failed",
    choices: [{ index: 0, message: { role: "assistant", content: "Partial summary" }, finish_reason: "stop" }],
    ...(summary ? { output_text: "Partial summary" } : {}) };
  const transformed = createChatToResponsesCompactionResponseTransform(200, { "content-type": "application/json" }, stream);
  transformed.stream.end(Buffer.from(JSON.stringify(source)));
  let body = "";
  for await (const chunk of transformed.stream) body += chunk;
  const output = stream ? sseDataFrames(body).map(frame => JSON.parse(frame)) : [JSON.parse(body)];
  expect(output).toHaveLength(1);
  expect(output[0].error).toBe(source.error);
  if (stream) expect(output[0].type).toBe("error");
  expect(body).not.toContain('"type":"compaction"');
  expect(body).not.toContain('"status":"completed"');
});
