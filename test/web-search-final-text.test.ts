import { expect, it } from "vitest";
import { encodeSearchResponse } from "../src/server/web-search-wire.js";
import { sseDataFrames } from "../src/server/sse-frames.js";
import { captureBody, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["none", "reasoning", "structured"])("streams a Responses final answer from %s output", companion => {
  const answer = "Synthetic final answer.";
  const output = companion === "none" ? [] : companion === "reasoning"
    ? [{ type: "reasoning", summary: [] }]
    : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }];
  const encoded = encodeSearchResponse({ status: "completed", output_text: answer, output },
    "openai_responses", "openai_responses", true);
  const events = sseDataFrames(encoded.body.toString()).map(value => JSON.parse(value));
  expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("")).toBe(answer);
});

it.each([false, true])("delivers top-level answer text after native search rejection over HTTP, stream=%s", async stream => {
  const answer = "Synthetic fallback answer.";
  const requests: unknown[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse(await captureBody(req));
    requests.push(body);
    if (body.tools?.some((tool: { type: string }) => tool.type === "web_search")) {
      writeJsonResponse(res, { error: { type: "invalid_request_error", message: "web_search is not supported" } }, 400);
    } else writeJsonResponse(res, { id: "resp_synthetic", status: "completed", output_text: answer,
      output: [{ id: "rs_synthetic", type: "reasoning", summary: [] }] });
  });
  const app = await startApp(upstream.url, undefined, { web_search_fallback: {
    mysearch: { url: `${upstream.url}/mcp`, authorization_env: "", tool_name: "search" },
    tavily: { url: "", authorization_env: "", tool_name: "tavily_search" }
  } });
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", stream,
    input: "Respond using existing information if enough.", tools: [{ type: "web_search" }] });
  const text = await response.text();
  expect(response.status).toBe(200);
  expect(requests).toHaveLength(2);
  const delivered = stream ? sseDataFrames(text).map(value => JSON.parse(value))
    .filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("")
    : JSON.parse(text).output_text;
  expect(delivered).toBe(answer);
});
