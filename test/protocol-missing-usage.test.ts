import { describe, expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

describe("translated missing usage", () => {
  it.each([false, true].flatMap(compact => [false, true].flatMap(stream =>
    ["missing", "empty", "zero", "nonzero"].map(usageKind => ({ compact, stream, usageKind }))
  )))("preserves usage knowledge, compact=$compact stream=$stream usage=$usageKind", async ({ compact, stream, usageKind }) => {
    const usage: { input_tokens?: number; output_tokens?: number } | undefined = usageKind === "missing" ? undefined : usageKind === "empty" ? {} : usageKind === "zero"
      ? { input_tokens: 0, output_tokens: 0 } : { input_tokens: 5, output_tokens: 3 };
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      if (stream) {
        res.end([
          { type: "message_start", message: { id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic", content: [], usage } },
          { type: "content_block_start", index: 0, content_block: compact ? { type: "compaction", content: "" } : { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: compact
            ? { type: "compaction_delta", content: "Synthetic answer" } : { type: "text_delta", text: "Synthetic answer" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
          { type: "message_stop" }
        ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      } else {
        res.end(JSON.stringify({ id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic", stop_reason: "end_turn",
          content: [compact ? { type: "compaction", content: "Synthetic answer" } : { type: "text", text: "Synthetic answer" }], usage }));
      }
    });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" }, compact: { upstream_mode: "primary" } });
    const response = await postJson(app.url, compact ? "/v1/responses/compact" : "/v1/responses", { model: "synthetic", input: "synthetic", stream });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(compact ? "cg1_" : "Synthetic answer");
    const entry = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(entry.stream_outcome).toBe("success");
    expect.soft(entry.input_tokens).toBe(usage?.input_tokens ?? null);
    expect.soft(entry.output_tokens).toBe(usage?.output_tokens ?? null);
    const observed = usageKind === "zero" || usageKind === "nonzero";
    expect.soft(entry.total_tokens).toBe(observed ? usage!.input_tokens! + usage!.output_tokens! : null);
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`).then(result => result.json());
    expect.soft(stats.summary.usage_observed_requests).toBe(observed ? 1 : 0);
  });
});
