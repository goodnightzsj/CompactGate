import http from "node:http";
import { zstdCompressSync, constants } from "node:zlib";
import { describe, expect, it } from "vitest";
import { requestJson } from "../src/server/upstream-json-client.js";
import { captureBody, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

describe("zstd actual EOF", () => {
  it.each(["complete", "missing", "corrupt"])("JSON catalog %s", async mode => {
    const encoded = zstdCompressSync('{"data":[{"id":"synthetic"}]}', { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
    const bytes = mode === "missing" ? encoded.subarray(0, -4) : Buffer.from(encoded);
    if (mode === "corrupt") bytes[bytes.length - 1] ^= 0xff;
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "zstd" });
      res.end(bytes);
    });
    const result = requestJson(new URL(upstream.url), {}, 1000);
    if (mode === "complete") await expect(result).resolves.toEqual({ data: [{ id: "synthetic" }] });
    else await expect(result).rejects.toThrow("Failed to decode upstream JSON response");
  });

  it.each([false, true].flatMap(anthropic => ["complete", "missing", "corrupt", "cancel"].map(mode => ({ anthropic, mode }))))(
    "anthropic=$anthropic mode=$mode", async ({ anthropic, mode }) => {
      const events = anthropic ? [
        { type: "message_start", message: { id: "msg_synthetic", model: "synthetic", type: "message", role: "assistant", content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "Synthetic answer" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
        { type: "message_stop" }
      ] : [{ type: "response.completed", response: { id: "resp_synthetic", status: "completed", model: "synthetic", output: [], usage: { input_tokens: 5, output_tokens: 3 } } }];
      const wire = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
      const encoded = zstdCompressSync(wire, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "zstd" });
        res.write(encoded.subarray(0, -4));
        const footer = Buffer.from(encoded.subarray(-4));
        if (mode === "corrupt") footer[0] ^= 0xff;
        const timer = setTimeout(() => res.end(mode === "missing" ? undefined : footer), mode === "cancel" ? 500 : 25);
        res.once("close", () => clearTimeout(timer));
      });
      const app = await startApp(upstream.url, undefined, { claude: { primary: { base_url: upstream.url } } });
      const requestId = await new Promise<string | undefined>((resolve, reject) => {
        const req = http.request(`${app.url}${anthropic ? "/anthropic/v1/messages" : "/v1/responses"}`, {
          method: "POST", headers: { "content-type": "application/json" }
        }, res => {
          res.resume();
          if (mode === "cancel") res.once("data", () => setTimeout(() => res.destroy(), 30));
          const done = () => resolve(res.headers["x-compactgate-request-id"] as string | undefined);
          res.once("end", done); res.once("close", done); res.once("error", done);
        });
        req.once("error", reject);
        req.end(JSON.stringify({ model: "synthetic", stream: true, max_tokens: 100,
          ...(anthropic ? { messages: [{ role: "user", content: "hello" }] } : { input: "hello" }) }));
      });
      const entry = await waitForLogEntry(app.url, row => row.request_id === requestId);
      if (mode === "cancel") expect(entry.client_disconnect_phase).toBe("after_terminal");
      else expect(entry.client_disconnect_phase).not.toBe("after_terminal");
      expect(entry.stream_outcome).toBe(mode === "complete" || mode === "cancel" ? "success" : "upstream_stream_incomplete");
      expect(Boolean(entry.error_summary)).toBe(mode !== "complete" && mode !== "cancel");
    }
  );
});
