import { expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

it.each([false, true].flatMap(stream => ["", " \n\t", "Preserve the deployment region eu-west-2."].map(content => ({ stream, content }))))
  ("agrees with real compaction usability stream=$stream content=$content", async ({ stream, content }) => {
  const json = { type: "message", id: "msg_probe", role: "assistant", content: [{ type: "compaction", content }], stop_reason: "compaction" };
  const wire = [
    { type: "message_start", message: { id: "msg_probe", role: "assistant", content: [] } },
    { type: "content_block_start", index: 0, content_block: { type: "compaction", content: null } },
    { type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "compaction" } },
    { type: "message_stop" }
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
    res.end(stream ? wire : JSON.stringify(json));
  });
  const app = await startApp(upstream.url, upstream.url, { compact: { upstream_protocol: "anthropic_messages", model_template: "{model}" } });
  const normal = await postJson(app.url, "/v1/responses/compact", { model: "fixture", input: "Synthetic context.", stream });
  const normalText = await normal.text();
  const usable = content.trim().length > 0;
  expect(normalText.includes(stream ? '"type":"response.failed"' : '"error":{'), normalText).toBe(!usable);
  const probe = await postJson(app.url, "/api/compact/capability-probe", { model: "fixture" });
  const result = await probe.json();
  expect(result.supported, JSON.stringify({ result, normalText })).toBe(usable);
});

it.each(["failed", "incomplete"])("preserves source JSON %s even when it contains a readable compaction", async status => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", status,
      content: [{ type: "compaction", content: "Synthetic partial summary." }] }));
  });
  const app = await startApp(upstream.url, upstream.url, { compact: { upstream_protocol: "anthropic_messages", model_template: "{model}" } });
  const result = await postJson(app.url, "/api/compact/capability-probe", { model: "fixture" }).then(response => response.json());
  expect(result).toMatchObject({ supported: false, upstream_status: 200, failure_reason: expect.stringContaining(status) });
});
