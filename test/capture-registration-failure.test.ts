import path from "node:path";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { DebugCaptureWriter } from "../src/server/debug-capture.js";
import { captureBody, cleanup, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

it.each([false, true])("settles a completed capture after an index failure (%s)", async fault => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-registration-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "resp_synthetic", status: "completed", output: [] }));
  });
  const app = await startApp(upstream.url, undefined, { logging: { capture_dir: dir } });
  const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
  const original = DebugCaptureWriter.prototype.write;
  let completed!: () => void;
  const finished = new Promise<void>(resolve => { completed = resolve; });
  const writer = vi.spyOn(DebugCaptureWriter.prototype, "write").mockImplementation(async function (this: DebugCaptureWriter, ...args) {
    try { return await original.apply(this, args); }
    finally { completed(); }
  });
  try {
    if (fault) db.exec(`CREATE TRIGGER synthetic_capture_registration_failure
      BEFORE UPDATE OF capture_path ON request_logs WHEN NEW.capture_status = 'present'
      BEGIN SELECT RAISE(FAIL, 'synthetic capture index failure'); END;`);
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Capture registration." });
    expect(response.status).toBe(200);
    await response.text();
    const id = response.headers.get("x-compactgate-request-id")!;
    await finished;
    if (fault) db.exec("DROP TRIGGER synthetic_capture_registration_failure;");
    const control = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Following capture." });
    await control.text();
    const controlId = control.headers.get("x-compactgate-request-id")!;
    await vi.waitFor(() => expect(db.prepare("SELECT capture_status FROM request_logs WHERE request_id=?").get(controlId)?.capture_status).toBe("present"));
    for (const suffix of ["", "/download", ""]) {
      const read = await fetch(app.url + `/api/logs/${id}/capture` + suffix);
      expect(read.status).toBe(fault ? 404 : 200);
      const body = await read.json();
      expect(body.request_id).toBe(id);
      if (fault) expect(body).toMatchObject({ capture_status: "none", error: "Capture not available" });
    }
    const row = db.prepare("SELECT capture_status, capture_path FROM request_logs WHERE request_id=?").get(id);
    expect(row?.capture_status).toBe(fault ? "none" : "present");
    if (fault) expect(row?.capture_path).toBeNull();
    const filename = (await readdir(dir)).find(name => name.endsWith(id + ".json"))!;
    expect(JSON.parse(await readFile(path.join(dir, filename), "utf8")).request_id).toBe(id);
    const health = await (await fetch(app.url + "/api/health")).json();
    expect(health.logger.persist_error_count).toBe(fault ? 1 : 0);
    if (fault) expect(health.logger.last_persist_error).toContain("update request capture: synthetic capture index failure");
  } finally {
    writer.mockRestore();
    db.close();
  }
});
