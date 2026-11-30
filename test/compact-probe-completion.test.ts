import { expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const item = (cipher: string) => ({ type: "compaction", encrypted_content: cipher });
const frame = (value: unknown, name?: string) => (name ? `event: ${name}\n` : "") + `data: ${JSON.stringify(value)}\n\n`;
const done = "data: [DONE]\n\n";
const itemDone = (cipher: string) => frame({ type: "response.output_item.done", item: item(cipher) });
const response = (status: string | undefined, cipher: string) => ({ object: "response.compaction", status, output: [item(cipher)] });

async function probe(wire: string, sse: boolean) {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" });
    res.end(wire);
  });
  const app = await startApp(upstream.url, upstream.url);
  const result = await postJson(app.url, "/api/compact/capability-probe", { model: "synthetic" });
  expect(result.status).toBe(200);
  return result.json();
}

it.each(["cancelled", "queued", "in_progress", "failed", "incomplete", "completed", undefined])(
  "requires completed or omitted JSON status, got %s", async status => {
    const supported = status === "completed" || status === undefined;
    expect(await probe(JSON.stringify(response(status, "opaque")), false)).toMatchObject({
      supported, compaction_item_count: 1, upstream_status: 200,
      failure_reason: supported ? null : expect.stringContaining(status)
    });
  }
);

it.each(["", " \n\t", "opaque"].flatMap(cipher => [false, true].map(sse => ({ cipher, sse }))))(
  "counts usable ciphertext only: '$cipher', SSE=$sse", async ({ cipher, sse }) => {
    const usable = cipher.trim() !== "";
    const wire = sse ? itemDone(cipher) + done : JSON.stringify(response("completed", cipher));
    expect(await probe(wire, sse)).toMatchObject({ supported: usable, compaction_item_count: usable ? 1 : 0,
      failure_reason: usable ? null : expect.stringContaining("compaction item") });
  }
);

it.each(["cancelled", "queued", "in_progress"].flatMap(status => ["data", "named"].map(shape => ({ status, shape }))))(
  "does not let a completed frame or later [DONE] override $status ($shape)", async ({ status, shape }) => {
    const terminal = shape === "data" ? frame({ type: "response.completed", response: { status } })
      : frame({ response: { status } }, "response.completed");
    expect(await probe(itemDone("opaque") + terminal + done, true)).toMatchObject({
      supported: false, compaction_item_count: 1, failure_reason: expect.stringContaining(status)
    });
  }
);

it("accepts progress followed by a usable completed snapshot", async () => {
  const progress = frame({ type: "response.in_progress", response: { status: "in_progress" } });
  const completed = frame({ type: "response.completed", response: response("completed", "opaque") });
  expect(await probe(progress + completed, true)).toMatchObject({
    supported: true, compaction_item_count: 1, terminal_event: "response.completed", failure_reason: null
  });
});

it("keeps an explicit cancellation despite a later [DONE]", async () => {
  const cancelled = frame({ type: "response.cancelled", response: { status: "cancelled" } });
  expect(await probe(itemDone("opaque") + cancelled + done, true)).toMatchObject({
    supported: false, compaction_item_count: 1, failure_reason: expect.stringContaining("cancelled")
  });
});
