import { expect, it } from "vitest";
import { createAnthropicStreamObserver, createOpenAiStreamObserver } from "../src/server/upstream-openai-stream.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const protocols = ["responses", "codex", "anthropic"] as const;
type Protocol = typeof protocols[number];
const terminal = (protocol: Protocol) => protocol === "anthropic" ? "message_stop" : protocol === "codex" ? "response.done" : "response.completed";
const observerFor = (protocol: Protocol) => protocol === "anthropic"
  ? createAnthropicStreamObserver({ "content-type": "text/event-stream" })!
  : createOpenAiStreamObserver({ "content-type": "text/event-stream" }, protocol === "codex" ? { sourceStreamProtocol: "codex" } : {})!;

it.each(protocols.flatMap(protocol => ["{not-json}", "null", "[]", '{"type":"response.in_progress"}'].map(data => ({ protocol, data }))))(
  "rejects malformed $protocol completion: $data", async ({ protocol, data }) => {
    const observer = observerFor(protocol);
    observer.observe(Buffer.from(`event: ${terminal(protocol)}\ndata: ${data}\n\n`));
    expect(await observer.finish()).toMatchObject({ sawCompletedEvent: false, sawFailedEvent: true,
      generationSample: null, errorSummary: expect.stringContaining("completion event") });
  });

it.each(protocols)("allows valid %s completion with an omitted redundant type", async protocol => {
  const observer = observerFor(protocol);
  observer.observe(Buffer.from(`event: ${terminal(protocol)}\ndata: {}\n\n`));
  expect(await observer.finish()).toMatchObject({ sawCompletedEvent: true, sawFailedEvent: false, errorSummary: null });
});

it.each((["responses", "codex"] as const).flatMap(protocol => ["in_progress", "queued", "cancelled"].map(status => ({ protocol, status }))))(
  "rejects a $protocol completion declaring status=$status", async ({ protocol, status }) => {
    const observer = observerFor(protocol);
    observer.observe(Buffer.from(`event: ${terminal(protocol)}\ndata: ${JSON.stringify({ type: terminal(protocol), response: { status } })}\n\n`));
    expect(await observer.finish()).toMatchObject({ sawCompletedEvent: false, sawFailedEvent: true,
      errorSummary: expect.stringContaining(status) });
  });

it("reports a malformed status without coercing an untrusted object", async () => {
  const observer = observerFor("responses");
  const event = { type: "response.completed", response: { status: { toString: null, valueOf: null } } };
  observer.observe(Buffer.from(`data: ${JSON.stringify(event)}\n\n`));
  expect(await observer.finish()).toMatchObject({ sawCompletedEvent: false, sawFailedEvent: true,
    errorSummary: expect.stringContaining("status: invalid") });
});

it.each(["responses", "anthropic"] as const)("records malformed native %s completion as a failure", async protocol => {
  const body = `event: ${terminal(protocol)}\ndata: {not-json}\n\n`;
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(body);
  });
  const app = await startApp(upstream.url, undefined, { claude: { base_url: upstream.url } });
  const response = await postJson(app.url, protocol === "responses" ? "/v1/responses" : "/anthropic/v1/messages",
    protocol === "responses" ? { model: "synthetic", input: "hello", stream: true }
      : { model: "synthetic", messages: [{ role: "user", content: "hello" }], max_tokens: 10, stream: true });
  await response.text();
  const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  expect(log.stream_outcome).not.toBe("success");
  expect(log.error_summary).toContain("completion event");
});
