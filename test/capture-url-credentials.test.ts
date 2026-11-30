import path from "node:path";
import { expect, it } from "vitest";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { captureBody, postJson, startApp, startUpstream, waitForCaptureRecords, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each(["none", "query", "userinfo"] as const)("does not persist %s credentials in captures", async carrier => {
  const secret = "synthetic-r17-private-value";
  const dir = await makeConfigDir();
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "resp_r17", object: "response", status: "completed", output: [] }));
  });
  const target = new URL(upstream.url);
  if (carrier === "userinfo") { target.username = "synthetic-user"; target.password = secret; }
  if (carrier === "query") target.searchParams.set("api_key", secret);
  const captureDir = path.join(dir, "captures");
  const app = await startApp(target.toString(), undefined, { logging: { capture_dir: captureDir } });
  const response = await postJson(app.url, "/v1/responses", { model: "fixture", input: "hello" });
  expect(response.status).toBe(200);
  await response.text();
  const requestId = response.headers.get("x-compactgate-request-id")!;
  await waitForLogEntry(app.url, entry => entry.request_id === requestId && entry.capture_status === "present");
  const [capture] = await waitForCaptureRecords(captureDir, 1);
  expect.soft(capture.upstream_url).not.toContain(secret);
  expect.soft(JSON.stringify(capture)).not.toContain(secret);
  const download = await fetch(`${app.url}/api/logs/${requestId}/capture/download`);
  expect(download.status).toBe(200);
  expect.soft(await download.text()).not.toContain(secret);
});
