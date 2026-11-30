import { expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each([
  ["padded zero", [{ total_tokens: 100 }, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }], 100],
  ["partial", [{ total_tokens: 100 }, { completion_tokens: 7 }], 100],
  ["corrected total", [{ total_tokens: 100 }, { completion_tokens: 7, total_tokens: 7 }], 7],
  ["corrected components", [{ completion_tokens: 100 }, { completion_tokens: 7 }], 7],
  ["floor overtakes total", [{ total_tokens: 5 }, { completion_tokens: 7 }], 7],
  ["floor correction", [{ total_tokens: 100 }, { completion_tokens: 110 }, { completion_tokens: 7 }], 100],
  ["invalid correction", [{ total_tokens: 100, prompt_tokens: 10 }, { total_tokens: 1 }], 100],
  ["zero only", [{ total_tokens: 0 }], 0]
] as const)("keeps the reported Chat total distinct from component estimates: %s", async (_name, usageFrames, expected) => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    const frames = [
      { choices: [{ index: 0, delta: { content: "answer" }, finish_reason: "stop" }] },
      ...usageFrames.map(usage => ({ choices: [], usage }))
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "openai_chat" } });
  for (const path of ["/v1/chat/completions", "/v1/responses"]) {
    const response = await postJson(app.url, path, { model: "synthetic", stream: true,
      ...(path === "/v1/responses" ? { input: "test" } : { messages: [{ role: "user", content: "test" }] }) });
    expect(response.status).toBe(200);
    const body = await response.text();
    if (path === "/v1/responses") expect(body).toContain(`"total_tokens":${expected}`);
    const row = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(row).toMatchObject({ stream_outcome: "success", total_tokens: expected });
  }
  const stats = await (await fetch(`${app.url}/api/logs/stats?view=usage`)).json();
  expect(stats.summary.total_tokens).toBe(expected * 2);
});
