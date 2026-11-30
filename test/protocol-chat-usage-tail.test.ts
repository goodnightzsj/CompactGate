import { describe, expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

describe("Chat cumulative usage tail", () => {
  it.each(["chat", "responses", "anthropic"].flatMap(client => ["none", "zero", "partial"].map(tail => ({ client, tail }))))("retains known usage client=$client tail=$tail", async ({ client, tail }) => {
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      const frames = [
        { id: "chat_synthetic", model: "synthetic", choices: [{ index: 0, delta: { content: "Synthetic answer" }, finish_reason: null }] },
        { id: "chat_synthetic", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: {
          prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 }
        } },
        ...(tail === "none" ? [] : [{ id: "chat_synthetic", choices: [], usage: tail === "zero"
          ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
          : { completion_tokens: 4 } }])
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
    });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "openai_chat" },
      claude: { primary: { base_url: upstream.url, upstream_protocol: "openai_chat", api_key_env: "" } } });
    const response = await postJson(app.url, client === "responses" ? "/v1/responses" : client === "chat" ? "/v1/chat/completions" : "/anthropic/v1/messages",
      { model: "synthetic", stream: true, max_tokens: 128,
        ...(client === "responses" ? { input: "synthetic" } : { messages: [{ role: "user", content: "synthetic" }] }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Synthetic answer");
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(entry.stream_outcome).toBe("success");
    const outputTokens = tail === "partial" ? 4 : 3;
    expect.soft(entry).toMatchObject({ input_tokens: client === "anthropic" ? 3 : 5,
      output_tokens: outputTokens, total_tokens: 5 + outputTokens, cached_input_tokens: 2, reasoning_tokens: 1 });
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(result => result.json());
    expect.soft(stats.summary).toMatchObject({ usage_observed_requests: 1, input_tokens: 5, output_tokens: outputTokens, total_tokens: 5 + outputTokens });
  });
});
