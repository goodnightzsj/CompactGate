import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { serializeHeaders } from "../src/server/debug-capture.js";
import { captureBody, cleanup, postJson, startApp, startUpstream, waitForCaptureRecords, waitForLogEntry } from "./helpers/server-test-utils.js";

for (const route of ["primary", "compact", "claude", "converted"] as const) {
  it.each(["x-goog-api-key", "x-anthropic-api-key", "x-api-key"])(`redacts passthrough credentials on ${route}: %s`, async header => {
    const secret = "fixture-synthetic-credential-only";
    const extraHeaders = { ["__proto__"]: "synthetic-diagnostic" };
    let forwardedHeader: string | undefined;
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "fixture-capture-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      expect(req.headers[header]).toBe(secret);
      const headerIndex = req.rawHeaders.findIndex((name, index) => index % 2 === 0 && name.toLowerCase() === "__proto__");
      forwardedHeader = headerIndex >= 0 ? req.rawHeaders[headerIndex + 1] : undefined;
      res.writeHead(200, { "content-type": "application/json", [header]: secret, "x-diagnostic": "retained" });
      res.end(JSON.stringify(route === "claude" || route === "converted"
        ? { id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }
        : { id: "resp_synthetic", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }));
    });
    const app = await startApp(upstream.url, upstream.url, {
      logging: { capture_dir: captureDir },
      primary: { api_key: "", api_key_env: "", extra_headers: extraHeaders, upstream_protocol: route === "converted" ? "anthropic_messages" : "openai_responses" },
      compact: { api_key: "", api_key_env: "", extra_headers: extraHeaders },
      claude: { primary: { base_url: upstream.url, api_key: "", api_key_env: "", extra_headers: extraHeaders } }
    });
    const response = await postJson(app.url, route === "claude" ? "/anthropic/v1/messages" : route === "compact" ? "/v1/responses/compact" : "/v1/responses",
      route === "claude" ? { model: "synthetic", max_tokens: 10, messages: [{ role: "user", content: "hello" }] }
        : { model: "synthetic", input: "hello" }, { [header]: secret });
    expect(response.status).toBe(200);
    await response.text();
    expect(forwardedHeader).toBe("synthetic-diagnostic");
    const requestId = response.headers.get("x-compactgate-request-id")!;
    const [capture] = await waitForCaptureRecords(captureDir, 1);
    await waitForLogEntry(app.url, row => row.request_id === requestId && row.capture_status === "present");
    const download = await fetch(`${app.url}/api/logs/${requestId}/capture/download`);
    expect(download.status).toBe(200);
    const downloaded = await download.text();
    expect.soft(capture.incoming_request.headers[header]).toBe("[redacted]");
    expect.soft(capture.upstream_request.headers[header]).toBe("[redacted]");
    expect.soft(capture.upstream_response.headers[header]).toBe("[redacted]");
    expect.soft(capture.upstream_response.headers["x-diagnostic"]).toBe("retained");
    expect.soft(capture.upstream_request.headers.__proto__).toBe("[redacted]");
    expect.soft(JSON.parse(downloaded).upstream_request.headers.__proto__).toBe("[redacted]");
    if (route === "converted") expect.soft(capture.client_response?.headers[header]).toBe("[redacted]");
    expect.soft(downloaded).not.toContain(secret);
  });
}

it.each(["X-Goog-Api-Key", "X-Anthropic-Api-Key", "Authorization"])("redacts mixed-case credential header %s", header => {
  expect(serializeHeaders({ [header]: "synthetic-only" })[header]).toBe("[redacted]");
});
