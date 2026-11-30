import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { CaptureRecord } from "../src/shared/types.js";
import { captureBody, cleanup, postJson, startApp, startUpstream, waitForCaptureRecords, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each(["primary", "compact", "claude", "converted"] as const)("redacts configured secret headers in captured %s responses", async route => {
  const secret = "fixture-synthetic-only-secret";
  const captureDir = await mkdtemp(path.join(os.tmpdir(), "fixture-capture-redaction-"));
  cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    expect(req.headers["x-fixture-secret"]).toBe(secret);
    res.writeHead(200, {
      "content-type": "application/json", "x-fixture-secret": String(req.headers["x-fixture-secret"]),
      "set-cookie": "fixture-synthetic-only-cookie", "x-non-secret": "retained-diagnostic"
    });
    res.end(JSON.stringify(route === "claude" || route === "converted"
      ? { id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", model: "synthetic", usage: { input_tokens: 1, output_tokens: 1 } }
      : { id: "resp_fixture", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }], model: "synthetic", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
  });
  const app = await startApp(upstream.url, upstream.url, {
    logging: { capture_dir: captureDir },
    primary: { upstream_protocol: route === "converted" ? "anthropic_messages" : "openai_responses", extra_headers: { "X-Fixture-Secret": secret } },
    compact: { extra_headers: { "X-Fixture-Secret": secret } },
    claude: { enabled: true, primary: { base_url: upstream.url, api_key: "synthetic-only-key", extra_headers: { "X-Fixture-Secret": secret } } }
  });
  const response = await postJson(app.url, route === "claude" ? "/anthropic/v1/messages" : route === "compact" ? "/v1/responses/compact" : "/v1/responses",
    route === "claude" ? { model: "synthetic", max_tokens: 10, messages: [{ role: "user", content: "hello" }] }
      : { model: "synthetic", input: "hello" });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-fixture-secret")).toBe(secret);
  await response.text();
  const requestId = response.headers.get("x-compactgate-request-id")!;
  const records = await waitForCaptureRecords(captureDir, 1);
  expect(records[0].upstream_request.headers["X-Fixture-Secret"] ?? records[0].upstream_request.headers["x-fixture-secret"]).toBe("[redacted]");
  expect(records[0].upstream_response.headers["set-cookie"]).toBe("[redacted]");
  expect(records[0].upstream_response.headers["x-non-secret"]).toBe("retained-diagnostic");
  await waitForLogEntry(app.url, entry => entry.request_id === requestId && entry.capture_status === "present");
  const downloaded = await fetch(`${app.url}/api/logs/${requestId}/capture/download`);
  expect(downloaded.status).toBe(200);
  const captured = await downloaded.json() as CaptureRecord;
  expect.soft(captured.upstream_response.headers["x-fixture-secret"]).toBe("[redacted]");
  if (route === "converted") {
    expect(captured.client_response).not.toBeNull();
    expect.soft(captured.client_response!.headers["x-fixture-secret"]).toBe("[redacted]");
  }
  expect.soft(JSON.stringify(records[0])).not.toContain(secret);
});
