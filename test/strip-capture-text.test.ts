import { spawnSync } from "node:child_process";
import { chmod, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { DebugCaptureWriter, type CaptureRecord } from "../src/server/debug-capture.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

const script = path.resolve("scripts/strip-capture-text.py");
const fixture = { incoming_request: { body: { text: "Synthetic body", base64: "U3ludGhldGljIGJvZHk=" } },
  upstream_response: { body: { text: "Only readable copy" } } };

it("retains and reports each unverified text field without printing its contents", async () => {
  const dir = await makeConfigDir();
  const name = path.join(dir, "compactgate-capture-test.json");
  const record = {
    incoming_request: { body: { text: "only readable copy", base64: "" } },
    upstream_request: { body: { text: "only readable copy", base64: "eA==" } },
    upstream_response: { body: { text: "x", base64: "eA==!" } },
    client_response: { body: { text: "x", base64: "eA==" } }
  };
  await writeFile(name, JSON.stringify(record));
  const result = spawnSync("python3", [script, dir, "--apply"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(JSON.parse(await readFile(name, "utf8"))).toEqual({ ...record, client_response: { body: { base64: "eA==" } } });
  for (const slot of ["incoming_request", "upstream_request", "upstream_response"]) expect(result.stdout).toContain(slot);
  expect(result.stdout).not.toContain("only readable copy");
});

it("round-trips a lone UTF-16 code unit while deduplicating legacy UTF-8 replacement text", async () => {
  const dir = await makeConfigDir();
  const name = path.join(dir, "compactgate-capture-test.json");
  const bytes = Buffer.from([0xff, 0xfe]);
  await writeFile(name, JSON.stringify({ source_model: "synthetic_\ud800", incoming_request: {
    body: { text: bytes.toString("utf8"), base64: bytes.toString("base64") } } }));
  const result = spawnSync("python3", [script, dir, "--apply"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(await readFile(name, "utf8"))).toEqual({ source_model: "synthetic_\ud800",
    incoming_request: { body: { base64: bytes.toString("base64") } } });
});

it.each([false, true])("strips a real writer's legal filename, long=%s", async long => {
  const dir = await makeConfigDir();
  const writer = DebugCaptureWriter.fromConfig(dir);
  const body = writer.serializeBody(Buffer.from("synthetic conversation"));
  const record: CaptureRecord = {
    request_id: "00000000-0000-0000-0000-000000000001", time: "2026-11-29T00:00:00.000Z",
    completed_at: "2026-11-29T00:00:01.000Z", route: "primary", method: "POST",
    path: long ? `/v1/responses?diagnostic=${"x".repeat(300)}` : "/v1/responses",
    upstream_url: "https://synthetic.invalid/v1/responses", upstream_host: "synthetic.invalid",
    source_model: "synthetic", target_model: "synthetic", compact_bridge_replacements: 0,
    compact_response_normalized: false, compact_response_normalize_reason: null,
    compact_response_synthetic_source: null, incoming_request: { headers: {}, body },
    upstream_request: { headers: {}, body }, upstream_response: { headers: {}, status: 200, body },
    client_response: null
  };
  const filename = await writer.write(record);
  await writer.flush();
  expect(filename).not.toBeNull();
  if (long) expect(path.basename(filename!).length).toBe(240);
  else expect(path.basename(filename!).length).toBeLessThan(240);
  // The maintenance script serves captures written before text/base64 deduplication.
  record.incoming_request.body = { ...body, text: "synthetic conversation" };
  await writeFile(filename!, JSON.stringify(record));
  const before = await stat(filename!);
  const result = spawnSync("python3", [script, dir, "--apply"], { encoding: "utf8", timeout: 5000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const after = await stat(filename!);
  expect(after.mode & 0o777).toBe(before.mode & 0o777);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(JSON.parse(await readFile(filename!, "utf8")).incoming_request.body).toEqual(body);
  expect(await readdir(dir)).toEqual([path.basename(filename!)]);
});

it.each([false, true].flatMap(apply => ["unlimited", "separated", "equals", "zero", "before-dir"].map(mode => ({ apply, mode }))))(
  "honors CLI limits without changing unselected files: apply=$apply mode=$mode", async ({ apply, mode }) => {
    const dir = await makeConfigDir();
    const files = ["compactgate-capture-1.json", "compactgate-capture-2.json", "unmanaged.json"].map(name => path.join(dir, name));
    const raw = JSON.stringify(fixture, null, 2);
    for (const file of files) { await writeFile(file, raw); await utimes(file, 1_700_000_000, 1_700_000_000); }
    const args = mode === "before-dir" ? ["--limit", "1", dir] : [dir,
      ...(mode === "separated" ? ["--limit", "1"] : mode === "equals" ? ["--limit=1"] : mode === "zero" ? ["--limit", "0"] : [])];
    const result = spawnSync("python3", [script, ...args, ...(apply ? ["--apply"] : [])], { encoding: "utf8", timeout: 5000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const selected = mode === "zero" ? 0 : mode === "unlimited" ? 2 : 1;
    expect(result.stdout).toContain(`scanned ${selected} | rewritten ${selected}`);
    expect(result.stdout.includes("dry run")).toBe(!apply);
    for (let index = 0; index < files.length; index++) {
      const text = await readFile(files[index], "utf8");
      if (apply && index < selected) {
        expect(JSON.parse(text)).toEqual({ incoming_request: { body: { base64: fixture.incoming_request.body.base64 } },
          upstream_response: fixture.upstream_response });
      } else expect(text).toBe(raw);
      expect((await stat(files[index])).mtimeMs).toBe(1_700_000_000_000);
    }
  });

it.each([["--limit"], ["--limit", "-1"], ["--limit", "invalid"], ["--lim", "1"], ["--unknown"]])(
  "rejects malformed arguments before writing: %j", async (...args) => {
    const dir = await makeConfigDir();
    const file = path.join(dir, "compactgate-capture-1.json");
    const raw = JSON.stringify(fixture);
    await writeFile(file, raw);
    const result = spawnSync("python3", [script, dir, "--apply", ...args], { encoding: "utf8", timeout: 5000 });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("error:");
    expect(await readFile(file, "utf8")).toBe(raw);
  });

it.each([0o600, 0o640, 0o644])("preserves capture permissions under a permissive umask (%s)", async mode => {
  const dir = await makeConfigDir();
  const file = path.join(dir, "compactgate-capture-private.json");
  await writeFile(file, JSON.stringify(fixture));
  await chmod(file, mode);
  const result = spawnSync("/bin/bash", ["-c", 'umask 000\nexec python3 "$1" "$2" --apply',
    "fixture", script, dir], { encoding: "utf8", timeout: 5000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(await readFile(file, "utf8")).incoming_request.body).toEqual({ base64: fixture.incoming_request.body.base64 });
  expect((await stat(file)).mode & 0o777).toBe(mode);
  expect(await readdir(dir)).toEqual([path.basename(file)]);
});

it("leaves the original intact and removes its private temporary file when replacement fails", async () => {
  const dir = await makeConfigDir();
  const file = path.join(dir, "compactgate-capture-private.json");
  const raw = JSON.stringify(fixture);
  await writeFile(file, raw, { mode: 0o600 });
  const result = spawnSync("python3", ["-c", [
    "import os, runpy, sys",
    "def reject_replace(source, target):",
    "    assert os.stat(source).st_mode & 0o777 == 0o600",
    "    raise OSError('synthetic replace failure')",
    "os.replace = reject_replace",
    "sys.argv = sys.argv[1:]",
    "runpy.run_path(sys.argv[0], run_name='__main__')"
  ].join("\n"), script, dir, "--apply"], { encoding: "utf8", timeout: 5000 });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("synthetic replace failure");
  expect(await readFile(file, "utf8")).toBe(raw);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await readdir(dir)).toEqual([path.basename(file)]);
});
