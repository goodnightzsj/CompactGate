import { expect, it } from "vitest";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each(["terminal-only", "incomplete-item", "completed-item"])("honors terminal tool state over HTTP: %s", async stage => {
  const incomplete = stage !== "completed-item";
  const item = { id: "fc_synthetic", type: "function_call", call_id: "call_synthetic", name: "echo",
    arguments: incomplete ? '{"value":' : '{"value":1}', status: incomplete ? "incomplete" : "completed" };
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: item.arguments },
      ...(stage !== "terminal-only" ? [{ type: "response.output_item.done", output_index: 0, item }] : []),
      { type: incomplete ? "response.incomplete" : "response.completed", response: { id: "resp_synthetic", model: "synthetic", status: incomplete ? "incomplete" : "completed",
        ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}), output: [item] } }
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url,
    upstream_protocol: "openai_responses", api_key: "synthetic", api_key_env: "" } } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 8, stream: true,
    messages: [{ role: "user", content: "Call echo" }], tools: [{ name: "echo", input_schema: { type: "object" } }] });
  const events = sseDataFrames(await response.text()).map(frame => JSON.parse(frame));
  const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  expect.soft(events.at(-1)?.type).toBe("message_stop");
  expect.soft(events.find(event => event.type === "message_delta")?.delta.stop_reason).toBe(incomplete ? "max_tokens" : "tool_use");
  expect.soft(log.error_summary).toBe(incomplete ? "max_output_tokens" : null);
});

it.each(["completed", "missing", "max_output_tokens", "content_filter"])("checks the response after an incomplete item: %s", async terminal => {
  const item = { type: "function_call", call_id: "call_synthetic", name: "echo", arguments: '{"value":', status: "incomplete" };
  const incomplete = terminal === "max_output_tokens" || terminal === "content_filter";
  const events = [{ type: "response.output_item.done", output_index: 0, item },
    ...(terminal === "missing" ? [] : [{ type: incomplete ? "response.incomplete" : "response.completed", response: {
      status: incomplete ? "incomplete" : "completed", output: [],
      ...(incomplete ? { incomplete_details: { reason: terminal } } : {})
    } }])];
  const stream = createResponsesToAnthropicStream();
  stream.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  let text = "";
  for await (const chunk of stream) text += chunk;
  const output = sseDataFrames(text).map(frame => JSON.parse(frame));
  expect(output.at(-1).type).toBe(incomplete ? "message_stop" : "error");
  if (incomplete) expect(output.find(event => event.type === "message_delta").delta.stop_reason)
    .toBe(terminal === "content_filter" ? "refusal" : "max_tokens");
});
