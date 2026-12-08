import { expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([
  { protocol: "openai_chat", reason: "length", incomplete: true },
  { protocol: "openai_chat", reason: "content_filter", incomplete: true },
  { protocol: "openai_chat", reason: "tool_calls", incomplete: false },
  { protocol: "anthropic_messages", reason: "max_tokens", incomplete: true },
  { protocol: "anthropic_messages", reason: "refusal", incomplete: true },
  { protocol: "anthropic_messages", reason: "tool_use", incomplete: false }
] as const)("retains JSON tool terminal state: $protocol $reason", async ({ protocol, reason, incomplete }) => {
  const args = protocol === "openai_chat" && incomplete ? '{"value":' : '{"value":1}';
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    writeJsonResponse(res, protocol === "openai_chat" ? {
      id: "chat_synthetic", object: "chat.completion", model: "synthetic", choices: [{ index: 0,
        finish_reason: reason, message: { role: "assistant", content: null, tool_calls: [{
          id: "call_synthetic", type: "function", function: { name: "echo", arguments: args }
        }] }
      }], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }
    } : {
      id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic", stop_reason: reason,
      content: [{ type: "tool_use", id: "call_synthetic", name: "echo", input: { value: 1 } }],
      usage: { input_tokens: 2, output_tokens: 3 }
    });
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: protocol } });
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", stream: false, input: "Call echo",
    tools: [{ type: "function", name: "echo", parameters: { type: "object" } }] });
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body.status).toBe(incomplete ? "incomplete" : "completed");
  expect(body.output).toMatchObject([{ type: "function_call", arguments: args,
    status: incomplete ? "incomplete" : "completed" }]);
});
