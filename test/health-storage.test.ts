import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { DebugCaptureWriter } from "../src/server/debug-capture.js";
import type { HealthResponse } from "../src/shared/types.js";
import { cleanup, startApp } from "./helpers/server-test-utils.js";

it("reports database and capture storage footprint in health", async () => {
  const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-health-capture-"));
  cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
  const app = await startApp(undefined, undefined, {
    logging: { capture_dir: captureDir, capture_dir_max_bytes: 4096, max_database_bytes: 2 * 1024 * 1024 }
  });

  const health = (await (await fetch(`${app.url}/api/health`)).json()) as HealthResponse;
  expect(health.logger.database_bytes).toBeGreaterThan(0);
  expect(health.logger.database_max_bytes).toBe(2 * 1024 * 1024);
  expect(health.capture.directory).toBe(captureDir);
  expect(health.capture.max_bytes).toBe(4096);
  expect(health.capture.bytes === null || health.capture.bytes >= 0).toBe(true);
  expect(health.runtime.pid).toBe(process.pid);
  expect(health.runtime.node_version).toBe(process.version);
  expect(Number.isFinite(Date.parse(health.runtime.started_at))).toBe(true);
  expect(health.runtime.uptime_ms).toBeGreaterThanOrEqual(0);
  const memory = health.runtime.memory;
  expect(memory.rss_bytes).toBeGreaterThan(0);
  expect(memory.heap_used_bytes).toBeGreaterThanOrEqual(0);
  expect(memory.heap_total_bytes).toBeGreaterThan(0);
  expect(memory.system_total_bytes).toBeGreaterThan(0);
  expect(memory.system_free_bytes).toBeGreaterThanOrEqual(0);
  expect(memory.system_free_bytes).toBeLessThanOrEqual(memory.system_total_bytes);
  const cpu = health.runtime.cpu;
  expect(cpu.load_average).toHaveLength(3);
  for (const value of cpu.load_average) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  expect(cpu.cpu_count).toBeGreaterThanOrEqual(1);
  expect(cpu.user_ms).toBeGreaterThanOrEqual(0);
  expect(cpu.system_ms).toBeGreaterThanOrEqual(0);
});

it("returns a zero footprint after scanning an empty capture directory", async () => {
  const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-health-capture-empty-"));
  cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
  const writer = DebugCaptureWriter.fromConfig(captureDir, 1024, 2048);
  await writer.pruneOldCaptures();
  expect(writer.usage()).toEqual({ directory: captureDir, bytes: 0, max_bytes: 2048 });
  await writer.flush();
});

it("reports zero footprint for a configured capture directory that does not exist yet", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "compactgate-health-capture-missing-"));
  cleanup.push(() => rm(parent, { recursive: true, force: true }));
  const captureDir = path.join(parent, "not-created-yet");
  const writer = DebugCaptureWriter.fromConfig(captureDir, 1024, 2048);
  await writer.pruneOldCaptures();
  expect(writer.usage()).toEqual({ directory: captureDir, bytes: 0, max_bytes: 2048 });
});

it("reports disabled capture without inventing a footprint", () => {
  const writer = DebugCaptureWriter.fromConfig(null, 1024, 2048);
  expect(writer.usage()).toEqual({ directory: null, bytes: null, max_bytes: 2048 });
});
