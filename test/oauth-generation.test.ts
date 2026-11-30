import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

function frame(type: string, value: object) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
}

const cases = (["codex", "claude"] as const).flatMap(scope =>
  ["response.completed", "response.done"].flatMap(terminal => [false, true].map(stream => ({ scope, terminal, stream }))));

it.each(cases)("retains source generation timing for OAuth $scope with $terminal and stream=$stream", async ({ scope, terminal, stream }) => {
  const part = { type: "output_text", text: "Synthetic answer.", annotations: [] };
  const item = { id: "msg_synthetic_generation", type: "message", role: "assistant", status: "completed", content: [part] };
  const sourceResponse = { id: "resp_synthetic_generation", object: "response", model: "synthetic-model" };
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame("response.created", { response: { ...sourceResponse, status: "in_progress", output: [] } }) +
      frame("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }) +
      frame("response.content_part.added", { output_index: 0, content_index: 0, part: { ...part, text: "" } }));
    await delay(50);
    res.write(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: part.text }));
    await delay(160);
    res.write(frame("response.output_text.done", { output_index: 0, content_index: 0, text: part.text }) +
      frame("response.content_part.done", { output_index: 0, content_index: 0, part }) +
      frame("response.output_item.done", { output_index: 0, item }) +
      frame(terminal, { response: { ...sourceResponse, status: "completed", output: [item], usage: { input_tokens: 20, output_tokens: 100, total_tokens: 120 } } }));
    await delay(20);
    res.end();
  });
  vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) =>
    http.request(new URL(target.pathname + target.search, upstream.url), {
      ...options, agent: undefined, headers: { ...options.headers, host: target.host }
    }, callback)) as typeof https.request);
  const issuer = oauthTestProvider("openai-codex");
  const app = await startApp(undefined, undefined, { primary_failover: { auto_schedule: false } }, issuer);
  const account = await issuer.authorize(app.config.oauth);
  await app.config.saveOAuthProfile(scope, account, "Synthetic generation sample", "synthetic-model", app.config.revision);
  await app.config.applyProfile(scope, app.config.toPublicConfig().profile_scopes[scope].profiles[0].id);
  const endpoint = scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages";
  const body = scope === "codex"
    ? { model: "synthetic-model", stream, input: "Synthetic request." }
    : { model: "synthetic-model", stream, max_tokens: 128, messages: [{ role: "user", content: "Synthetic request." }] };
  const response = await postJson(app.url, endpoint, body);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(part.text);
  const entry = await waitForLogEntry(app.url, value => value.request_id === response.headers.get("x-compactgate-request-id"));
  expect(entry).toMatchObject({ stream_outcome: "success", input_tokens: 20, output_tokens: 100, total_tokens: 120 });
  expect(entry.generation_sample?.output_tokens).toBe(100);
  expect(entry.generation_sample!.duration_ms).toBeGreaterThanOrEqual(100);
});
