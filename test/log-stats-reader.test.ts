import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLogStats } from "../src/server/logger-analytics.js";
import { RequestLogger } from "../src/server/logger.js";
import { LogStatsBusyError, LogStatsReader } from "../src/server/log-stats-reader.js";

const range = { from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" };
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(rows = 1) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-stats-worker-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const databasePath = path.join(dir, "logs.sqlite");
  const logger = new RequestLogger(10, databasePath, { maxDatabaseBytes: 0 });
  cleanups.push(() => logger.close());
  const writer = new DatabaseSync(databasePath);
  cleanups.push(() => writer.close());
  writer.exec(`
    WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < ${rows})
    INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, input_tokens, total_tokens)
    SELECT '2026-08-07T00:00:00.000Z', CASE WHEN n % 10 = 0 THEN 'compact' ELSE 'primary' END,
      'POST', '/v1/responses', 200, n, 'fixture.invalid', CAST(n AS TEXT), 10, 10 FROM rows
  `);
  return { logger, writer, databasePath };
}

describe("log statistics reader", () => {
  it("runs stats away from the event loop and reuses current committed data after writes and deletes", async () => {
    const { logger, writer } = await fixture(10_000);
    await logger.statsAsync({ ...range, view: "usage" });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const full = await logger.statsAsync({ ...range, includeOverview: true });
      expect(full.summary.requests).toBe(10_000);
      expect(full.overview?.retained.summary.total_tokens).toBe(100_000);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
    writer.exec("UPDATE request_logs SET input_tokens = 20, total_tokens = 20 WHERE id = 1; DELETE FROM request_logs WHERE id > 5");
    const updated = await logger.statsAsync({ ...range, includeOverview: true });
    expect(updated.summary).toMatchObject({ requests: 5, input_tokens: 60, total_tokens: 60 });
    expect(updated.overview?.retained.summary).toEqual(expect.objectContaining({ requests: 5, total_tokens: 60 }));
    expect(updated.trend.reduce((sum, row) => sum + row.requests, 0)).toBe(5);
    expect(updated.by_route.reduce((sum, row) => sum + row.requests, 0)).toBe(5);
  });

  it("adds the equally long window before the range when compare=previous is requested", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, input_tokens, total_tokens, error_summary)
      VALUES ('2026-08-06T12:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 30, 'fixture.invalid', 'prev-1', 5, 5, NULL),
             ('2026-08-06T13:00:00.000Z', 'primary', 'POST', '/v1/responses', 500, 50, 'fixture.invalid', 'prev-2', 0, 0, 'boom'),
             ('2026-08-07T12:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 'fixture.invalid', 'current-1', 7, 7, NULL)
    `);
    expect(readLogStats(writer, range).previous).toBeUndefined();
    const compared = readLogStats(writer, { ...range, compare: "previous" });
    expect(compared.summary.requests).toBe(2);
    expect(compared.previous).toMatchObject({
      from: "2026-08-06T00:00:00.000Z",
      to: "2026-08-07T00:00:00.000Z",
      summary: {
        requests: 2,
        error_requests: 1,
        total_tokens: 5,
        duration_p50_ms: 30,
        duration_p95_ms: 50
      }
    });
    const usageCompared = readLogStats(writer, { ...range, view: "usage", compare: "previous" });
    expect(usageCompared.previous).toMatchObject({
      from: "2026-08-06T00:00:00.000Z",
      to: "2026-08-07T00:00:00.000Z",
      summary: { requests: 2, total_tokens: 5 }
    });
    expect(usageCompared.previous?.summary).not.toHaveProperty("duration_p50_ms");
    expect(usageCompared.previous?.summary.average_rpm).toBeGreaterThan(0);
  });

  it("groups the full stats snapshot by HTTP status code", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, error_summary)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 502, 5, 'fixture.invalid', 's-1', 'upstream down'),
             ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 502, 5, 'fixture.invalid', 's-2', 'upstream down'),
             ('2026-08-07T00:02:00.000Z', 'compact', 'POST', '/v1/responses/compact', 429, 5, 'fixture.invalid', 's-3', 'rate limited')
    `);
    const full = readLogStats(writer, range);
    expect(full.by_status).toEqual([
      { status: 502, requests: 2, error_requests: 2, total_tokens: 0, average_duration_ms: 5 },
      { status: 200, requests: 1, error_requests: 0, total_tokens: 10, average_duration_ms: 1 },
      { status: 429, requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 5 }
    ]);
    expect(full.by_endpoint).toEqual(expect.arrayContaining([
      expect.objectContaining({ endpoint: "/v1/responses", requests: 3, average_duration_ms: 11 / 3 }),
      expect.objectContaining({ endpoint: "/v1/responses/compact", requests: 1, average_duration_ms: 5 })
    ]));
    expect(full.by_model).toEqual([
      expect.objectContaining({ model: null, requests: 4, average_duration_ms: 4 })
    ]);
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("by_status");
  });

  it("groups the full stats snapshot by upstream credential label", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, key_name, total_tokens)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'c-1', 'primary-a', 10),
             ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 502, 5, 'fixture.invalid', 'c-2', 'primary-a', 0),
             ('2026-08-07T00:02:00.000Z', 'claude', 'POST', '/v1/messages', 200, 5, 'fixture.invalid', 'c-3', 'claude-b', 7)
    `);
    const full = readLogStats(writer, range);
    expect(full.by_credential).toEqual([
      { credential: "primary-a", requests: 2, error_requests: 1, total_tokens: 10, average_duration_ms: 5 },
      { credential: null, requests: 1, error_requests: 0, total_tokens: 10, average_duration_ms: 1 },
      { credential: "claude-b", requests: 1, error_requests: 0, total_tokens: 7, average_duration_ms: 5 }
    ]);
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("by_credential");
  });

  it("groups the full stats snapshot by Claude scene and ignores rows without a known scene", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, claude_scene, error_summary)
      VALUES ('2026-08-07T00:00:00.000Z', 'claude', 'POST', '/v1/messages', 200, 10, 'fixture.invalid', 'sc-1', 5, 'default', NULL),
             ('2026-08-07T00:01:00.000Z', 'claude', 'POST', '/v1/messages', 200, 30, 'fixture.invalid', 'sc-2', 15, 'default', NULL),
             ('2026-08-07T00:02:00.000Z', 'claude', 'POST', '/v1/messages', 502, 20, 'fixture.invalid', 'sc-3', 0, 'background', 'upstream down'),
             ('2026-08-07T00:03:00.000Z', 'claude', 'POST', '/v1/messages', 200, 5, 'fixture.invalid', 'sc-4', 2, 'long_context', NULL),
             ('2026-08-07T00:04:00.000Z', 'claude', 'POST', '/v1/messages', 200, 5, 'fixture.invalid', 'sc-5', 2, 'legacy_scene', NULL),
             ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'sc-6', 2, NULL, NULL)
    `);
    const full = readLogStats(writer, range);
    expect(full.by_scene).toEqual([
      { scene: "default", requests: 2, error_requests: 0, total_tokens: 20, average_duration_ms: 20 },
      { scene: "background", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 20 },
      { scene: "long_context", requests: 1, error_requests: 0, total_tokens: 2, average_duration_ms: 5 }
    ]);
    expect(readLogStats(writer, { ...range, route: "claude" }).by_scene).toEqual(full.by_scene);
    expect(readLogStats(writer, { ...range, route: "primary" }).by_scene).toEqual([]);
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("by_scene");
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("scene_trend");
  });

  it("buckets Claude scene trend by UTC hour and scopes it like the rest of the stats", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, claude_scene)
      VALUES ('2026-08-07T00:10:00.000Z', 'claude', 'POST', '/v1/messages', 200, 5, 'fixture.invalid', 'st-1', 'default'),
             ('2026-08-07T00:50:00.000Z', 'claude', 'POST', '/v1/messages', 502, 5, 'fixture.invalid', 'st-2', 'default'),
             ('2026-08-07T01:05:00.000Z', 'claude', 'POST', '/v1/messages', 200, 5, 'fixture.invalid', 'st-3', 'background'),
             ('2026-08-07T01:20:00.000Z', 'claude', 'POST', '/v1/messages', 200, 5, 'fixture.invalid', 'st-4', 'background'),
             ('2026-08-07T01:30:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'st-5', NULL)
    `);
    const full = readLogStats(writer, range);
    expect(full.scene_trend).toEqual([
      { bucket_start: "2026-08-07T00:00:00.000Z", scene: "default", requests: 2, error_requests: 1 },
      { bucket_start: "2026-08-07T01:00:00.000Z", scene: "background", requests: 2, error_requests: 0 }
    ]);
    expect(readLogStats(writer, { ...range, scene: "background" }).scene_trend).toEqual([
      { bucket_start: "2026-08-07T01:00:00.000Z", scene: "background", requests: 2, error_requests: 0 }
    ]);
    expect(readLogStats(writer, { ...range, route: "primary" }).scene_trend).toEqual([]);
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("scene_trend");
  });

  it("scopes the full and usage stats snapshots by Claude scene", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, claude_scene, key_name, error_summary)
      VALUES ('2026-08-07T00:00:00.000Z', 'claude', 'POST', '/v1/messages', 200, 10, 'fixture.invalid', 'ss-1', 5, 'default', 'claude-a', NULL),
             ('2026-08-07T00:01:00.000Z', 'claude', 'POST', '/v1/messages', 200, 30, 'fixture.invalid', 'ss-2', 15, 'background', 'claude-a', NULL),
             ('2026-08-07T00:02:00.000Z', 'claude', 'POST', '/v1/messages', 502, 20, 'fixture.invalid', 'ss-3', 0, 'background', 'claude-a', 'upstream down'),
             ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 40, 'fixture.invalid', 'ss-4', 7, NULL, 'primary-a', NULL)
    `);
    const scoped = { ...range, scene: "background" as const };
    const full = readLogStats(writer, { ...scoped, includeOverview: true });
    expect(full.range).toMatchObject(scoped);
    expect(full.summary).toMatchObject({ requests: 2, error_requests: 1, total_tokens: 15, average_duration_ms: 25 });
    expect(full.by_route).toEqual([expect.objectContaining({ route: "claude", requests: 2 })]);
    expect(full.by_scene).toEqual([
      { scene: "background", requests: 2, error_requests: 1, total_tokens: 15, average_duration_ms: 25 }
    ]);
    expect(full.scene_trend).toEqual([
      { bucket_start: "2026-08-07T00:00:00.000Z", scene: "background", requests: 2, error_requests: 1 }
    ]);
    expect(full.by_model).toEqual([expect.objectContaining({ requests: 2 })]);
    expect(full.by_credential).toEqual([
      { credential: "claude-a", requests: 2, error_requests: 1, total_tokens: 15, average_duration_ms: 25 }
    ]);
    expect(full.trend.reduce((sum, row) => sum + row.requests, 0)).toBe(2);
    expect(full.slowest_requests.map((row) => row.request_id)).toEqual(["ss-2", "ss-3"]);
    expect(full.overview?.retained.summary.requests).toBe(2);
    expect(readLogStats(writer, { ...scoped, route: "claude" }).summary.requests).toBe(2);
    expect(readLogStats(writer, { ...scoped, route: "primary" }).summary.requests).toBe(0);
    expect(readLogStats(writer, { ...scoped, compare: "previous" }).previous).toMatchObject({
      summary: { requests: 0 }
    });
    const usage = readLogStats(writer, { ...scoped, view: "usage" });
    expect(usage.range).toMatchObject(scoped);
    expect(usage.summary).toMatchObject({ requests: 2, total_tokens: 15 });
    expect(usage).not.toHaveProperty("by_scene");
    expect(usage).not.toHaveProperty("scene_trend");
  });

  it("scopes the full and usage stats snapshots by request status", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs;");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, error_summary)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 'fixture.invalid', 'st-normal', 5, NULL),
             ('2026-08-07T00:01:00.000Z', 'claude', 'POST', '/v1/messages', 200, 30, 'fixture.invalid', 'st-soft', 15, 'soft failure'),
             ('2026-08-07T00:02:00.000Z', 'claude', 'POST', '/v1/messages', 502, 20, 'fixture.invalid', 'st-error', 0, 'upstream down'),
             ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 500, 40, 'fixture.invalid', 'st-boom', 3, 'boom')
    `);
    const errors = { ...range, status: "error" as const };
    const full = readLogStats(writer, { ...errors, includeOverview: true });
    expect(full.range).toMatchObject(errors);
    expect(full.summary).toMatchObject({ requests: 3, normal_requests: 0, error_requests: 3, total_tokens: 18, average_duration_ms: 30 });
    expect(full.by_route).toEqual([
      expect.objectContaining({ route: "claude", requests: 2 }),
      expect.objectContaining({ route: "primary", requests: 1 })
    ]);
    expect(full.by_status).toEqual([
      { status: 200, requests: 1, error_requests: 1, total_tokens: 15, average_duration_ms: 30 },
      { status: 500, requests: 1, error_requests: 1, total_tokens: 3, average_duration_ms: 40 },
      { status: 502, requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 20 }
    ]);
    expect(full.trend.reduce((sum, row) => sum + row.requests, 0)).toBe(3);
    expect(full.slowest_requests.map((row) => row.request_id)).toEqual(["st-boom", "st-soft", "st-error"]);
    expect(full.overview?.retained.summary.requests).toBe(3);
    expect(readLogStats(writer, { ...errors, route: "claude" }).summary.requests).toBe(2);
    expect(readLogStats(writer, { ...errors, route: "primary" }).summary.requests).toBe(1);
    expect(readLogStats(writer, { ...errors, compare: "previous" }).previous).toMatchObject({
      summary: { requests: 0 }
    });
    const usage = readLogStats(writer, { ...errors, view: "usage" });
    expect(usage.range).toMatchObject(errors);
    expect(usage.summary).toMatchObject({ requests: 3, error_requests: 3, total_tokens: 18 });
    const normal = readLogStats(writer, { ...range, status: "normal" });
    expect(normal.range).toMatchObject({ status: "normal" });
    expect(normal.summary).toMatchObject({ requests: 1, normal_requests: 1, error_requests: 0, total_tokens: 5, average_duration_ms: 10 });
    expect(normal.slowest_requests.map((row) => row.request_id)).toEqual(["st-normal"]);
    expect(readLogStats(writer, range).summary).toMatchObject({ requests: 4, normal_requests: 1, error_requests: 3 });
  });

  it("scopes the full and usage stats snapshots by effective response model", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs;");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, response_model, response_model_source, target_model)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 'fixture.invalid', 'md-alpha-1', 5, 'alpha', 'upstream', NULL),
             ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 20, 'fixture.invalid', 'md-alpha-2', 7, 'alpha', 'upstream', NULL),
             ('2026-08-07T00:02:00.000Z', 'claude', 'POST', '/v1/messages', 502, 30, 'fixture.invalid', 'md-beta-1', 0, 'beta', 'upstream', NULL),
             ('2026-08-07T00:03:00.000Z', 'claude', 'POST', '/v1/messages', 200, 10, 'fixture.invalid', 'md-beta-2', 0, 'beta', 'upstream', NULL),
             ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 30, 'fixture.invalid', 'md-fallback-1', 3, NULL, 'target_fallback', 'alpha'),
             ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses', 200, 50, 'fixture.invalid', 'md-unknown-1', 11, NULL, 'upstream', NULL)
    `);
    const alpha = { ...range, model: "alpha" as const };
    const full = readLogStats(writer, { ...alpha, includeOverview: true });
    expect(full.range).toMatchObject(alpha);
    expect(full.summary).toMatchObject({ requests: 3, normal_requests: 3, error_requests: 0, total_tokens: 15, average_duration_ms: 20 });
    expect(full.by_model.map((row) => [row.model, row.requests])).toEqual([["alpha", 3]]);
    expect(full.model_options).toEqual([
      { model: "alpha", requests: 3 },
      { model: "beta", requests: 2 },
      { model: null, requests: 1 }
    ]);
    expect(full.slowest_requests.map((row) => row.request_id)).toEqual(["md-fallback-1", "md-alpha-2", "md-alpha-1"]);
    expect(full.overview?.retained.summary.requests).toBe(3);
    expect(readLogStats(writer, { ...alpha, route: "claude" }).summary.requests).toBe(0);
    expect(readLogStats(writer, { ...alpha, compare: "previous" }).previous).toMatchObject({
      summary: { requests: 0 }
    });
    const usage = readLogStats(writer, { ...alpha, view: "usage" });
    expect(usage.range).toMatchObject(alpha);
    expect(usage.summary).toMatchObject({ requests: 3, total_tokens: 15 });
    expect(usage.model_options).toEqual(full.model_options);
    expect(usage.by_model.map((row) => [row.model, row.requests])).toEqual([["alpha", 3]]);

    const unknown = readLogStats(writer, { ...range, model: null });
    expect(unknown.range).toMatchObject({ model: null });
    expect(unknown.summary).toMatchObject({ requests: 1, total_tokens: 11, average_duration_ms: 50 });
    expect(unknown.slowest_requests.map((row) => row.request_id)).toEqual(["md-unknown-1"]);
    expect(unknown.model_options).toEqual(full.model_options);

    const betaErrors = readLogStats(writer, { ...range, model: "beta", status: "error" });
    expect(betaErrors.summary).toMatchObject({ requests: 1, error_requests: 1 });
    expect(betaErrors.slowest_requests.map((row) => row.request_id)).toEqual(["md-beta-1"]);
    expect(betaErrors.model_options).toEqual([{ model: "beta", requests: 1 }]);

    const all = readLogStats(writer, range);
    expect(all.summary.requests).toBe(6);
    expect(all.model_options).toEqual(full.model_options);
  });

  it("lists every model option while by_model keeps the top 12 groups", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs;");
    const insert = writer.prepare(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, response_model, response_model_source)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 'fixture.invalid', ?, ?, 'upstream')
    `);
    for (let model = 1; model <= 15; model++) {
      for (let n = 0; n < model; n++) insert.run(`model-${model}-${n}`, `model-${model}`);
    }
    const full = readLogStats(writer, range);
    const options = full.model_options ?? [];
    expect(full.by_model.map((row) => [row.model, row.requests])).toEqual(
      Array.from({ length: 12 }, (_, index) => [`model-${15 - index}`, 15 - index])
    );
    expect(options).toHaveLength(15);
    expect(options.slice(0, 3)).toEqual([
      { model: "model-15", requests: 15 },
      { model: "model-14", requests: 14 },
      { model: "model-13", requests: 13 }
    ]);
    const scoped = readLogStats(writer, { ...range, model: "model-3" });
    expect(scoped.by_model.map((row) => [row.model, row.requests])).toEqual([["model-3", 3]]);
    expect(scoped.model_options).toEqual(options);
    expect(readLogStats(writer, { ...range, view: "usage" }).model_options).toEqual(options);
  });

  it("groups the full stats snapshot by routing profile and scopes every aggregate by profile", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs;");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, profile_id, profile_name, error_summary)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 'fixture.invalid', 'pr-1', 5, 'profile-a', 'Old Name', NULL),
             ('2026-08-07T00:01:00.000Z', 'claude', 'POST', '/v1/messages', 502, 30, 'fixture.invalid', 'pr-2', 0, 'profile-a', 'Profile A', 'upstream down'),
             ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'pr-3', 7, 'profile-b', 'Profile B', NULL),
             ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'pr-4', 2, NULL, NULL, NULL)
    `);
    const profileA = {
      profile_id: "profile-a", profile_name: "Profile A", requests: 2, error_requests: 1,
      usage_observed_requests: 2, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
      cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 5,
      average_duration_ms: 20, average_generation_tps: null
    };
    const unrecordedRow = {
      profile_id: null, profile_name: null, requests: 1, error_requests: 0,
      usage_observed_requests: 1, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
      cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 2,
      average_duration_ms: 5, average_generation_tps: null
    };
    const profileB = {
      profile_id: "profile-b", profile_name: "Profile B", requests: 1, error_requests: 0,
      usage_observed_requests: 1, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
      cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 7,
      average_duration_ms: 5, average_generation_tps: null
    };
    const full = readLogStats(writer, { ...range, includeOverview: true, compare: "previous" });
    expect(full.by_profile).toEqual([profileA, unrecordedRow, profileB]);
    expect(readLogStats(writer, { ...range, view: "usage" }).by_profile).toEqual([profileA, unrecordedRow, profileB]);
    const scoped = { ...range, profile_id: "profile-a" as const };
    const filtered = readLogStats(writer, { ...scoped, includeOverview: true, compare: "previous" });
    expect(filtered.range).toMatchObject(scoped);
    expect(filtered.summary).toMatchObject({ requests: 2, error_requests: 1, total_tokens: 5, average_duration_ms: 20 });
    expect(filtered.by_profile).toEqual([profileA]);
    expect(filtered.trend.reduce((sum, row) => sum + row.requests, 0)).toBe(2);
    expect(filtered.slowest_requests.map((row) => row.request_id)).toEqual(["pr-2", "pr-1"]);
    expect(filtered.overview?.retained.summary.requests).toBe(2);
    const unrecorded = readLogStats(writer, { ...range, profile_id: null });
    expect(unrecorded.range).toMatchObject({ profile_id: null });
    expect(unrecorded.summary).toMatchObject({ requests: 1, total_tokens: 2 });
    expect(unrecorded.by_profile).toEqual([unrecordedRow]);
    expect(readLogStats(writer, { ...range, profile_id: "missing" }).summary.requests).toBe(0);
    const usage = readLogStats(writer, { ...range, view: "usage", profile_id: "profile-a" });
    expect(usage.range).toMatchObject(scoped);
    expect(usage.summary).toMatchObject({ requests: 2, total_tokens: 5 });
    expect(usage.by_profile).toEqual([profileA]);
  });

  it("buckets total duration and returns the slowest requests in the full view only", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, first_token_ms, error_summary)
      VALUES
        ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 50, 'fixture.invalid', 'd-50', 20, NULL),
        ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 150, 'fixture.invalid', 'd-150', 60, NULL),
        ('2026-08-07T00:02:00.000Z', 'compact', 'POST', '/v1/responses/compact', 502, 450, 'fixture.invalid', 'd-450', NULL, 'upstream down'),
        ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1500, 'fixture.invalid', 'd-1500', 400, NULL),
        ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5000, 'fixture.invalid', 'd-5000', 900, NULL),
        ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses', 200, 15000, 'fixture.invalid', 'd-15000', 1200, NULL),
        ('2026-08-07T00:06:00.000Z', 'primary', 'POST', '/v1/responses', 200, 40000, 'fixture.invalid', 'd-40000', 3000, NULL),
        ('2026-08-07T00:07:00.000Z', 'primary', 'POST', '/v1/responses', 200, 40001, 'fixture.invalid', 'd-40001', 3001, NULL),
        ('2026-08-07T00:08:00.000Z', 'primary', 'POST', '/v1/responses', 500, 120, 'fixture.invalid', 'd-120', NULL, 'boom')
    `);
    const full = readLogStats(writer, range);
    expect(full.duration_histogram).toEqual([
      { min_ms: 0, max_ms: 100, requests: 2, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 2, error_requests: 1 },
      { min_ms: 300, max_ms: 1_000, requests: 1, error_requests: 1 },
      { min_ms: 1_000, max_ms: 3_000, requests: 1, error_requests: 0 },
      { min_ms: 3_000, max_ms: 10_000, requests: 1, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 1, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 2, error_requests: 0 }
    ]);
    expect(full.slowest_requests.map((row) => [
      row.request_id, row.duration_ms, row.status, row.route, row.endpoint,
      row.response_model, row.first_token_ms, row.is_error, row.time
    ])).toEqual([
      ["d-40001", 40001, 200, "primary", "/v1/responses", null, 3001, false, "2026-08-07T00:07:00.000Z"],
      ["d-40000", 40000, 200, "primary", "/v1/responses", null, 3000, false, "2026-08-07T00:06:00.000Z"],
      ["d-15000", 15000, 200, "primary", "/v1/responses", null, 1200, false, "2026-08-07T00:05:00.000Z"],
      ["d-5000", 5000, 200, "primary", "/v1/responses", null, 900, false, "2026-08-07T00:04:00.000Z"],
      ["d-1500", 1500, 200, "primary", "/v1/responses", null, 400, false, "2026-08-07T00:03:00.000Z"]
    ]);
    const usage = readLogStats(writer, { ...range, view: "usage" });
    expect(usage).not.toHaveProperty("duration_histogram");
    expect(usage).not.toHaveProperty("slowest_requests");
  });

  it("buckets first-token latency and returns the slowest first-token requests in the full view only", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id, error_summary)
      VALUES
        ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 120, 20, 'fixture.invalid', 'f-20', NULL),
        ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 200, 60, 'fixture.invalid', 'f-60', NULL),
        ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 502, 800, 400, 'fixture.invalid', 'f-400', 'upstream down'),
        ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1500, 900, 'fixture.invalid', 'f-900', NULL),
        ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 2500, 1200, 'fixture.invalid', 'f-1200', NULL),
        ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5000, 3000, 'fixture.invalid', 'f-3000', NULL),
        ('2026-08-07T00:06:00.000Z', 'primary', 'POST', '/v1/responses', 200, 6000, 3001, 'fixture.invalid', 'f-3001', NULL),
        ('2026-08-07T00:07:00.000Z', 'primary', 'POST', '/v1/responses', 200, 500, NULL, 'fixture.invalid', 'f-null', NULL)
    `);
    const full = readLogStats(writer, range);
    expect(full.first_token_histogram).toEqual([
      { min_ms: 0, max_ms: 100, requests: 2, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 0, error_requests: 0 },
      { min_ms: 300, max_ms: 1_000, requests: 2, error_requests: 1 },
      { min_ms: 1_000, max_ms: 3_000, requests: 1, error_requests: 0 },
      { min_ms: 3_000, max_ms: 10_000, requests: 2, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
    ]);
    expect(full.slowest_first_token_requests.map((row) => [
      row.request_id, row.first_token_ms, row.duration_ms, row.status, row.is_error, row.time
    ])).toEqual([
      ["f-3001", 3001, 6000, 200, false, "2026-08-07T00:06:00.000Z"],
      ["f-3000", 3000, 5000, 200, false, "2026-08-07T00:05:00.000Z"],
      ["f-1200", 1200, 2500, 200, false, "2026-08-07T00:04:00.000Z"],
      ["f-900", 900, 1500, 200, false, "2026-08-07T00:03:00.000Z"],
      ["f-400", 400, 800, 502, true, "2026-08-07T00:02:00.000Z"]
    ]);
    const usage = readLogStats(writer, { ...range, view: "usage" });
    expect(usage).not.toHaveProperty("first_token_histogram");
    expect(usage).not.toHaveProperty("slowest_first_token_requests");
  });

  it("buckets post-first-token latency and returns the slowest post-first-token requests in the full view only", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id, error_summary)
      VALUES
        ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 120, 80, 'fixture.invalid', 'p-40', NULL),
        ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 300, 200, 'fixture.invalid', 'p-100', NULL),
        ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 502, 800, 400, 'fixture.invalid', 'p-err', 'upstream down'),
        ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 2000, 500, 'fixture.invalid', 'p-1500', NULL),
        ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 6000, 1000, 'fixture.invalid', 'p-5000', NULL),
        ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses', 200, 30000, 0, 'fixture.invalid', 'p-30000', NULL),
        ('2026-08-07T00:06:00.000Z', 'primary', 'POST', '/v1/responses', 200, 500, NULL, 'fixture.invalid', 'p-null', NULL),
        ('2026-08-07T00:07:00.000Z', 'primary', 'POST', '/v1/responses', 200, 100, 300, 'fixture.invalid', 'p-short', NULL),
        ('2026-08-07T00:08:00.000Z', 'primary', 'POST', '/v1/responses', 200, -5, 0, 'fixture.invalid', 'p-negative', NULL),
        ('2026-08-07T00:09:00.000Z', 'primary', 'POST', '/v1/responses', 200, 100, -10, 'fixture.invalid', 'p-neg-first', NULL)
    `);
    const full = readLogStats(writer, range);
    expect(full.post_first_token_histogram).toEqual([
      { min_ms: 0, max_ms: 100, requests: 1, error_requests: 0 },
      { min_ms: 100, max_ms: 300, requests: 1, error_requests: 0 },
      { min_ms: 300, max_ms: 1_000, requests: 1, error_requests: 1 },
      { min_ms: 1_000, max_ms: 3_000, requests: 1, error_requests: 0 },
      { min_ms: 3_000, max_ms: 10_000, requests: 1, error_requests: 0 },
      { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
      { min_ms: 30_000, max_ms: null, requests: 1, error_requests: 0 }
    ]);
    expect(full.slowest_post_first_token_requests.map((row) => [
      row.request_id, row.duration_ms, row.first_token_ms, row.status, row.is_error, row.time
    ])).toEqual([
      ["p-30000", 30000, 0, 200, false, "2026-08-07T00:05:00.000Z"],
      ["p-5000", 6000, 1000, 200, false, "2026-08-07T00:04:00.000Z"],
      ["p-1500", 2000, 500, 200, false, "2026-08-07T00:03:00.000Z"],
      ["p-err", 800, 400, 502, true, "2026-08-07T00:02:00.000Z"],
      ["p-100", 300, 200, 200, false, "2026-08-07T00:01:00.000Z"]
    ]);
    expect(full.summary).toMatchObject({
      post_first_token_p50_ms: 400,
      post_first_token_p95_ms: 30000,
      average_post_first_token_ms: 37040 / 6
    });
    const usage = readLogStats(writer, { ...range, view: "usage" });
    expect(usage).not.toHaveProperty("post_first_token_histogram");
    expect(usage).not.toHaveProperty("slowest_post_first_token_requests");
    expect(usage.summary).not.toHaveProperty("post_first_token_p50_ms");
    expect(usage.summary).not.toHaveProperty("post_first_token_p95_ms");
    // The average stays in the usage summary, like the other average latencies.
    expect(usage.summary.average_post_first_token_ms).toBeCloseTo(37040 / 6);
  });

  it("groups the full stats snapshot by stream outcome and omits it from the usage view", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, stream_outcome, total_tokens)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'o-1', 'success', 10),
             ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 504, 5, 'fixture.invalid', 'o-2', 'timeout', 0),
             ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 502, 5, 'fixture.invalid', 'o-3', 'timeout', 0),
             ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'o-4', NULL, 3),
             ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'o-5', 'legacy_unknown', 0)
    `);
    const full = readLogStats(writer, range);
    expect(full.by_outcome).toEqual([
      { outcome: null, requests: 3, error_requests: 1, total_tokens: 13, average_duration_ms: 11 / 3 },
      { outcome: "timeout", requests: 2, error_requests: 2, total_tokens: 0, average_duration_ms: 5 },
      { outcome: "success", requests: 1, error_requests: 0, total_tokens: 10, average_duration_ms: 5 }
    ]);
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("by_outcome");
  });

  it("groups the full stats snapshot by trimmed error summary and omits it from the usage view", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, error_summary, total_tokens)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 502, 10, 'fixture.invalid', 'e-1', 'upstream down', 4),
             ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 502, 30, 'fixture.invalid', 'e-2', '  upstream down  ', 0),
             ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 500, 20, 'fixture.invalid', 'e-3', 'boom', 0),
             ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'e-4', NULL, 1),
             ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5, 'fixture.invalid', 'e-5', '   ', 1)
    `);
    const full = readLogStats(writer, range);
    expect(full.by_error).toEqual([
      { error_summary: "upstream down", requests: 2, error_requests: 2, total_tokens: 4, average_duration_ms: 20 },
      { error_summary: "boom", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 20 }
    ]);
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("by_error");
  });

  it("aggregates search fallback records and ignores malformed or unknown ones", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, web_search_recovery)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-1',
              '{"reason":"unsupported","native_status":400,"providers":["mysearch"],"searches":1,"model_rounds":2,"outcome":"success"}'),
             ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-2',
              '{"reason":"unsupported","native_status":400,"providers":["mysearch"],"searches":1,"model_rounds":2,"outcome":"success"}'),
             ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 502, 10, 'fixture.invalid', 'sr-3',
              '{"reason":"native_error","native_status":502,"native_error":"boom","providers":["mysearch","tavily"],"searches":2,"model_rounds":3,"outcome":"failed"}'),
             ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-4',
              '{"reason":"remembered","native_status":null,"providers":[],"searches":0,"model_rounds":0,"outcome":"running"}'),
             ('2026-08-07T00:04:00.000Z', 'claude', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-5',
              '{"reason":"always","native_status":null,"providers":["tavily"],"searches":1,"model_rounds":2,"outcome":"success"}'),
             ('2026-08-07T00:05:00.000Z', 'claude', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-6',
              '{"reason":"wire_format","native_status":null,"providers":["mysearch"],"searches":3,"model_rounds":4,"outcome":"success"}'),
             ('2026-08-07T00:06:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-7', 'not json'),
             ('2026-08-07T00:07:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-8',
              '{"reason":"unknown","native_status":null,"providers":[],"searches":0,"model_rounds":0,"outcome":"success"}'),
             ('2026-08-07T00:08:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-9',
              '{"reason":"always","outcome":"weird"}'),
             ('2026-08-07T00:09:00.000Z', 'primary', 'POST', '/anthropic/v1/messages', 200, 10, 'fixture.invalid', 'sr-10',
              '["not","an","object"]')
    `);
    const full = readLogStats(writer, range);
    expect(full.search_recovery).toEqual({
      requests: 6, success_requests: 4, failed_requests: 1, running_requests: 1, searches: 8,
      reasons: [
        { reason: "unsupported", requests: 2, failed_requests: 0, searches: 2 },
        { reason: "always", requests: 1, failed_requests: 0, searches: 1 },
        { reason: "native_error", requests: 1, failed_requests: 1, searches: 2 },
        { reason: "remembered", requests: 1, failed_requests: 0, searches: 0 },
        { reason: "wire_format", requests: 1, failed_requests: 0, searches: 3 }
      ],
      providers: [
        { provider: "mysearch", requests: 3 },
        { provider: "tavily", requests: 2 }
      ]
    });
    const claude = readLogStats(writer, { ...range, route: "claude" });
    expect(claude.search_recovery).toEqual({
      requests: 2, success_requests: 2, failed_requests: 0, running_requests: 0, searches: 4,
      reasons: [
        { reason: "always", requests: 1, failed_requests: 0, searches: 1 },
        { reason: "wire_format", requests: 1, failed_requests: 0, searches: 3 }
      ],
      providers: [
        { provider: "mysearch", requests: 1 },
        { provider: "tavily", requests: 1 }
      ]
    });
    expect(readLogStats(writer, { ...range, view: "usage" })).not.toHaveProperty("search_recovery");
  });

  it("adds per-model duration and first-token percentiles to the full view only", async () => {
    const { writer } = await fixture();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id, response_model, response_model_source)
      VALUES ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 100, 40, 'fixture.invalid', 'm-1', 'alpha', 'upstream'),
             ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 500, 60, 'fixture.invalid', 'm-2', 'alpha', 'upstream'),
             ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 200, 300, 80, 'fixture.invalid', 'm-3', 'alpha', 'upstream'),
             ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 200, 100, 'fixture.invalid', 'm-4', 'alpha', 'upstream'),
             ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 400, 120, 'fixture.invalid', 'm-5', 'alpha', 'upstream'),
             ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses', 200, 20, 15, 'fixture.invalid', 'm-6', 'beta', 'upstream'),
             ('2026-08-07T00:06:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 25, 'fixture.invalid', 'm-7', 'beta', 'upstream'),
             ('2026-08-07T00:07:00.000Z', 'primary', 'POST', '/v1/responses', 200, -5, -3, 'fixture.invalid', 'm-8', 'gamma', 'upstream'),
             ('2026-08-07T00:08:00.000Z', 'primary', 'POST', '/v1/responses', 200, 70, 70, 'fixture.invalid', 'm-9', NULL, 'target_fallback')
    `);
    writer.exec("UPDATE request_logs SET target_model = 'delta' WHERE request_id = 'm-9'");
    const full = readLogStats(writer, range);
    expect(full.by_model.map((row) => [
      row.model, row.requests, row.duration_p50_ms, row.duration_p95_ms, row.first_token_p50_ms, row.first_token_p95_ms,
      row.post_first_token_p50_ms, row.post_first_token_p95_ms
    ])).toEqual([
      ["alpha", 5, 300, 500, 80, 120, 220, 440],
      ["beta", 2, 10, 20, 15, 25, 5, 5],
      [null, 1, 1, 1, null, null, null, null],
      ["delta", 1, 70, 70, 70, 70, 0, 0],
      ["gamma", 1, null, null, null, null, null, null]
    ]);
    expect(full.by_model.map((row) => [
      row.model, row.average_duration_ms, row.average_first_token_ms, row.average_post_first_token_ms
    ])).toEqual([
      ["alpha", 300, 80, 220],
      ["beta", 15, 20, 5],
      [null, 1, null, null],
      ["delta", 70, 70, 0],
      ["gamma", null, null, null]
    ]);
    expect(full.by_model.map((row) => [
      row.model, row.duration_samples, row.first_token_samples, row.post_first_token_samples
    ])).toEqual([
      ["alpha", 5, 5, 5],
      ["beta", 2, 2, 1],
      [null, 1, 0, 0],
      ["delta", 1, 1, 1],
      ["gamma", 0, 0, 0]
    ]);
    expect([
      full.summary.duration_samples, full.summary.first_token_samples, full.summary.post_first_token_samples
    ]).toEqual([9, 8, 7]);
    const usage = readLogStats(writer, { ...range, view: "usage" });
    expect(usage.summary).not.toHaveProperty("duration_samples");
    expect(usage.summary).not.toHaveProperty("first_token_samples");
    expect(usage.summary).not.toHaveProperty("post_first_token_samples");
    expect(usage.by_model.every((row) =>
      !("duration_p50_ms" in row) && !("duration_p95_ms" in row) &&
      !("first_token_p50_ms" in row) && !("first_token_p95_ms" in row) &&
      !("post_first_token_p50_ms" in row) && !("post_first_token_p95_ms" in row) &&
      !("duration_samples" in row) && !("first_token_samples" in row) && !("post_first_token_samples" in row)
    )).toBe(true);
    expect(usage.by_model.map((row) => [row.model, row.average_first_token_ms, row.average_post_first_token_ms])).toEqual([
      ["alpha", 80, 220],
      ["beta", 20, 5],
      [null, null, null],
      ["delta", 70, 0],
      ["gamma", null, null]
    ]);
  });

  it("derives generation throughput from valid samples and ignores malformed ones", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, response_model, response_model_source, generation_sample)
      VALUES
        ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-1', 'alpha', 'upstream', '{"first_output_ms":100,"duration_ms":500,"output_tokens":100}'),
        ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-2', 'alpha', 'upstream', '{"first_output_ms":50,"duration_ms":250,"output_tokens":50}'),
        ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-3', 'alpha', 'upstream', '{"first_output_ms":0,"duration_ms":1000,"output_tokens":100}'),
        ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-4', 'beta', 'upstream', '{"first_output_ms":20,"duration_ms":200,"output_tokens":80}'),
        ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-5', 'beta', 'upstream', '{"first_output_ms":0,"duration_ms":50,"output_tokens":100}'),
        ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-6', 'beta', 'upstream', 'not json'),
        ('2026-08-07T00:06:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-7', 'gamma', 'upstream', '{"first_output_ms":0,"duration_ms":500,"output_tokens":true}'),
        ('2026-08-07T00:07:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-8', 'gamma', 'upstream', '{"first_output_ms":0,"duration_ms":"500","output_tokens":100}'),
        ('2026-08-07T00:08:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-9', 'gamma', 'upstream', NULL),
        ('2026-08-07T00:09:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-10', 'gamma', 'upstream', '{"first_output_ms":0,"duration_ms":500,"output_tokens":-1}'),
        ('2026-08-07T00:10:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-11', 'gamma', 'upstream', '{"first_output_ms":-1,"duration_ms":500,"output_tokens":100}'),
        ('2026-08-07T00:11:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-12', 'gamma', 'upstream', '{"duration_ms":500,"output_tokens":100}'),
        ('2026-08-07T00:12:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1000, 'fixture.invalid', 'g-13', 'gamma', 'upstream', '{"first_output_ms":0,"duration_ms":500,"output_tokens":100.5}')
    `);
    const rounded = (value: number | null) => value === null ? null : Math.round(value * 100) / 100;
    const full = readLogStats(writer, range);
    expect(full.summary.average_generation_tps).toBeCloseTo(225);
    expect(full.summary.generation_p50_tps).toBe(200);
    expect(full.summary.generation_p95_tps).toBe(400);
    expect(full.summary.generation_samples).toBe(4);
    expect(full.generation_tps_histogram).toEqual([
      { min_tps: 0, max_tps: 10, requests: 0, error_requests: 0 },
      { min_tps: 10, max_tps: 30, requests: 0, error_requests: 0 },
      { min_tps: 30, max_tps: 60, requests: 0, error_requests: 0 },
      { min_tps: 60, max_tps: 120, requests: 1, error_requests: 0 },
      { min_tps: 120, max_tps: 240, requests: 2, error_requests: 0 },
      { min_tps: 240, max_tps: null, requests: 1, error_requests: 0 }
    ]);
    expect(full.trend[0].average_generation_tps).toBeCloseTo(225);
    expect(full.trend[0].generation_p50_tps).toBe(200);
    expect(full.trend[0].generation_p95_tps).toBe(400);
    expect(full.by_model.map((row) => [row.model, rounded(row.average_generation_tps)])).toEqual([
      ["gamma", null],
      ["alpha", 166.67],
      ["beta", 400]
    ]);
    expect(full.by_model.map((row) => [
      row.model, row.generation_p50_tps, row.generation_p95_tps, row.generation_samples
    ])).toEqual([
      ["gamma", null, null, 0],
      ["alpha", 200, 200, 3],
      ["beta", 400, 400, 1]
    ]);
    expect(full.slowest_generation_requests.map((row) => [row.request_id, row.generation_tps])).toEqual([
      ["g-3", 100],
      ["g-2", 200],
      ["g-1", 200],
      ["g-4", 400]
    ]);
    expect(full.slowest_generation_requests[0]).toMatchObject({
      response_model: "alpha", status: 200, duration_ms: 1000, is_error: false, endpoint: "/v1/responses"
    });
    const usage = readLogStats(writer, { ...range, view: "usage" });
    expect(usage.summary.average_generation_tps).toBeCloseTo(225);
    expect(usage.summary).not.toHaveProperty("generation_p50_tps");
    expect(usage.summary).not.toHaveProperty("generation_p95_tps");
    expect(usage.summary).not.toHaveProperty("generation_samples");
    expect(usage).not.toHaveProperty("generation_tps_histogram");
    expect(usage).not.toHaveProperty("slowest_generation_requests");
    expect(usage.trend[0].average_generation_tps).toBeCloseTo(225);
    expect(usage.trend[0].generation_p50_tps).toBe(200);
    expect(usage.trend[0].generation_p95_tps).toBe(400);
    expect(usage.by_model.map((row) => [row.model, rounded(row.average_generation_tps)])).toEqual([
      ["gamma", null],
      ["alpha", 166.67],
      ["beta", 400]
    ]);
    for (const row of usage.by_model) {
      expect(row).not.toHaveProperty("generation_p50_tps");
      expect(row).not.toHaveProperty("generation_p95_tps");
      expect(row).not.toHaveProperty("generation_samples");
    }
  });

  it("scopes every aggregate to one route when the stats request filters by route", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs");
    // The five-minute overview window is [generatedAt - 5min, generatedAt); a row
    // stamped with the same millisecond as generatedAt would fall outside it.
    const now = new Date(Date.now() - 1000).toISOString();
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id, response_model, response_model_source, input_tokens, total_tokens, error_summary, generation_sample)
      VALUES
        ('2026-08-07T00:10:00.000Z', 'claude', 'POST', '/v1/messages', 200, 1000, 100, 'fixture.invalid', 'c-1', 'claude-a', 'upstream', 10, 10, NULL, '{"first_output_ms":50,"duration_ms":500,"output_tokens":100}'),
        ('2026-08-07T00:20:00.000Z', 'claude', 'POST', '/v1/messages', 502, 300, NULL, 'fixture.invalid', 'c-2', 'claude-a', 'upstream', 0, 0, 'boom', NULL),
        ('2026-08-07T00:30:00.000Z', 'primary', 'POST', '/v1/responses', 200, 5000, 200, 'fixture.invalid', 'p-1', 'gpt-a', 'upstream', 10, 10, NULL, NULL),
        ('2026-08-07T00:40:00.000Z', 'primary', 'POST', '/v1/responses', 200, 100, NULL, 'fixture.invalid', 'p-2', 'gpt-a', 'upstream', 10, 10, NULL, NULL),
        ('2026-08-07T00:50:00.000Z', 'compact', 'POST', '/v1/responses/compact', 200, 200, NULL, 'fixture.invalid', 'k-1', 'gpt-a', 'upstream', 10, 10, NULL, NULL),
        ('2026-08-06T12:00:00.000Z', 'claude', 'POST', '/v1/messages', 200, 600, NULL, 'fixture.invalid', 'prev-c', 'claude-a', 'upstream', 10, 10, NULL, NULL),
        ('2026-08-06T13:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 50, NULL, 'fixture.invalid', 'prev-p', 'gpt-a', 'upstream', 10, 10, NULL, NULL),
        ('${now}', 'claude', 'POST', '/v1/messages', 200, 10, NULL, 'fixture.invalid', 'now-c', 'claude-a', 'upstream', 1, 1, NULL, NULL),
        ('${now}', 'primary', 'POST', '/v1/responses', 200, 10, NULL, 'fixture.invalid', 'now-p', 'gpt-a', 'upstream', 1, 1, NULL, NULL)
    `);
    const options = { ...range, includeOverview: true, compare: "previous" } as const;
    const all = readLogStats(writer, options);
    expect(all.summary.requests).toBe(5);
    expect(all.range).toMatchObject(range);
    expect(all.range).not.toHaveProperty("route");
    const scoped = readLogStats(writer, { ...options, route: "claude" });
    expect(scoped.range).toMatchObject({ ...range, route: "claude" });
    expect(scoped.summary).toMatchObject({ requests: 2, error_requests: 1, total_tokens: 10 });
    expect(scoped.by_route).toEqual([expect.objectContaining({ route: "claude", requests: 2 })]);
    expect(scoped.trend.reduce((sum, row) => sum + row.requests, 0)).toBe(2);
    expect(scoped.by_model.map((row) => [row.model, row.requests])).toEqual([["claude-a", 2]]);
    expect(scoped.by_endpoint.map((row) => [row.endpoint, row.requests])).toEqual([["/v1/messages", 2]]);
    expect(scoped.by_status.map((row) => row.status).sort()).toEqual([200, 502]);
    expect(scoped.summary.duration_p50_ms).toBe(300);
    expect(scoped.summary.duration_p95_ms).toBe(1000);
    expect(scoped.summary.duration_samples).toBe(2);
    expect(scoped.summary.generation_p50_tps).toBe(200);
    expect(scoped.summary.generation_samples).toBe(1);
    expect(scoped.by_model[0]).toMatchObject({
      generation_p50_tps: 200, generation_p95_tps: 200, generation_samples: 1
    });
    expect(scoped.slowest_requests.map((row) => row.request_id)).toEqual(["c-1", "c-2"]);
    expect(scoped.slowest_generation_requests.map((row) => row.request_id)).toEqual(["c-1"]);
    expect(scoped.previous?.summary).toMatchObject({ requests: 1, average_duration_ms: 600 });
    expect(scoped.overview?.retained.summary.requests).toBe(4);
    expect(scoped.overview?.recent.five_minutes.requests).toBe(1);
    expect(scoped.retained_range.oldest_at).toBe("2026-08-06T12:00:00.000Z");
    expect(all.overview?.retained.summary.requests).toBe(9);
    expect(all.overview?.recent.five_minutes.requests).toBe(2);
    expect(readLogStats(writer, { ...range, route: "compact" }).summary.requests).toBe(1);
    const usage = readLogStats(writer, { ...range, view: "usage", route: "claude" });
    expect(usage.range).toMatchObject({ ...range, route: "claude" });
    expect(usage.summary.requests).toBe(2);
    expect(usage.summary.error_requests).toBe(1);
    expect(usage.by_model.map((row) => [row.model, row.requests])).toEqual([["claude-a", 2]]);
    expect(usage).not.toHaveProperty("slowest_requests");
  });

  it("returns the per-model token composition in both views", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, response_model, response_model_source, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens, total_tokens, additive_cached_input_tokens)
      VALUES
        ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 100, 'fixture.invalid', 't-1', 'alpha', 'upstream', 100, 20, 30, 10, 4, 140, 1),
        ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 200, 'fixture.invalid', 't-2', 'beta', 'upstream', 50, 7, 0, 0, 0, 57, 0)
    `);
    const columns = (rows: Array<{
      model: string | null;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
      reasoning_tokens: number;
      total_tokens: number;
    }>) => rows.map((row) => [
      row.model, row.input_tokens, row.output_tokens, row.cache_read_tokens,
      row.cache_creation_tokens, row.reasoning_tokens, row.total_tokens
    ]);
    const expected = [
      ["alpha", 140, 20, 30, 10, 4, 160],
      ["beta", 50, 7, 0, 0, 0, 57]
    ];
    expect(columns(readLogStats(writer, range).by_model)).toEqual(expected);
    expect(columns(readLogStats(writer, { ...range, view: "usage" }).by_model)).toEqual(expected);
  });

  it("adds per-endpoint duration, first-token and post-first-token percentiles to the full view only", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id)
      VALUES
        ('2026-08-07T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 100, 40, 'fixture.invalid', 'e-1'),
        ('2026-08-07T00:01:00.000Z', 'primary', 'POST', '/v1/responses', 200, 500, 60, 'fixture.invalid', 'e-2'),
        ('2026-08-07T00:02:00.000Z', 'primary', 'POST', '/v1/responses', 200, 300, 80, 'fixture.invalid', 'e-3'),
        ('2026-08-07T00:03:00.000Z', 'primary', 'POST', '/v1/responses', 200, 200, 100, 'fixture.invalid', 'e-4'),
        ('2026-08-07T00:04:00.000Z', 'primary', 'POST', '/v1/responses', 200, 400, 120, 'fixture.invalid', 'e-5'),
        ('2026-08-07T00:05:00.000Z', 'primary', 'POST', '/v1/responses?trace=1', 200, 600, 130, 'fixture.invalid', 'e-6'),
        ('2026-08-07T00:06:00.000Z', 'claude', 'POST', '/v1/messages?beta=true', 200, 20, 15, 'fixture.invalid', 'e-7'),
        ('2026-08-07T00:07:00.000Z', 'claude', 'POST', '/v1/messages?beta=true', 200, 10, 25, 'fixture.invalid', 'e-8'),
        ('2026-08-07T00:08:00.000Z', 'primary', 'GET', '/v1/models', 200, -5, -3, 'fixture.invalid', 'e-9')
    `);
    const full = readLogStats(writer, range);
    expect(full.by_endpoint.map((row) => [
      row.endpoint, row.requests, row.duration_p50_ms, row.duration_p95_ms,
      row.first_token_p50_ms, row.first_token_p95_ms, row.post_first_token_p50_ms, row.post_first_token_p95_ms
    ])).toEqual([
      ["/v1/responses", 6, 300, 600, 80, 130, 220, 470],
      ["/v1/messages", 2, 10, 20, 15, 25, 5, 5],
      ["/v1/models", 1, null, null, null, null, null, null]
    ]);
    expect(full.by_endpoint.map((row) => [
      row.endpoint, row.average_duration_ms, row.average_first_token_ms, row.average_post_first_token_ms
    ])).toEqual([
      ["/v1/responses", 350, 530 / 6, 1570 / 6],
      ["/v1/messages", 15, 20, 5],
      ["/v1/models", null, null, null]
    ]);
    expect(full.by_endpoint.map((row) => [
      row.endpoint, row.duration_samples, row.first_token_samples, row.post_first_token_samples
    ])).toEqual([
      ["/v1/responses", 6, 6, 6],
      ["/v1/messages", 2, 2, 1],
      ["/v1/models", 0, 0, 0]
    ]);
    const usage = readLogStats(writer, { ...range, view: "usage" });
    expect(usage.by_endpoint.every((row) =>
      !("duration_p50_ms" in row) && !("duration_p95_ms" in row) &&
      !("first_token_p50_ms" in row) && !("first_token_p95_ms" in row) &&
      !("post_first_token_p50_ms" in row) && !("post_first_token_p95_ms" in row) &&
      !("duration_samples" in row) && !("first_token_samples" in row) && !("post_first_token_samples" in row)
    )).toBe(true);
    expect(usage.by_endpoint.map((row) => [row.endpoint, row.average_first_token_ms, row.average_post_first_token_ms])).toEqual([
      ["/v1/responses", 530 / 6, 1570 / 6],
      ["/v1/messages", 20, 5],
      ["/v1/models", null, null]
    ]);
  });

  it("adds hourly and calendar-day latency percentiles to trend rows in both views", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id)
      VALUES
        ('2026-08-07T00:10:00.000Z', 'primary', 'POST', '/v1/responses', 200, 100, 40, 'fixture.invalid', 't-1'),
        ('2026-08-07T00:20:00.000Z', 'primary', 'POST', '/v1/responses', 200, 500, 60, 'fixture.invalid', 't-2'),
        ('2026-08-07T00:30:00.000Z', 'primary', 'POST', '/v1/responses', 200, 300, 80, 'fixture.invalid', 't-3'),
        ('2026-08-07T00:40:00.000Z', 'primary', 'POST', '/v1/responses', 200, 200, 100, 'fixture.invalid', 't-4'),
        ('2026-08-07T00:50:00.000Z', 'primary', 'POST', '/v1/responses', 200, 400, 120, 'fixture.invalid', 't-5'),
        ('2026-08-07T01:10:00.000Z', 'primary', 'POST', '/v1/responses', 200, 20, 15, 'fixture.invalid', 't-6'),
        ('2026-08-07T01:20:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 25, 'fixture.invalid', 't-7'),
        ('2026-08-07T01:30:00.000Z', 'primary', 'POST', '/v1/responses', 200, -5, -3, 'fixture.invalid', 't-8'),
        ('2026-08-07T01:40:00.000Z', 'primary', 'POST', '/v1/responses', 200, 70, 70, 'fixture.invalid', 't-9'),
        ('2026-08-07T16:30:00.000Z', 'primary', 'POST', '/v1/responses', 200, 900, 200, 'fixture.invalid', 't-10')
    `);
    const full = readLogStats(writer, range);
    expect(full.trend.map((row) => [
      row.bucket_start, row.duration_p50_ms, row.duration_p95_ms,
      row.first_token_p50_ms, row.first_token_p95_ms,
      row.post_first_token_p50_ms, row.post_first_token_p95_ms
    ])).toEqual([
      ["2026-08-07T00:00:00.000Z", 300, 500, 80, 120, 220, 440],
      ["2026-08-07T01:00:00.000Z", 20, 70, 25, 70, 0, 5],
      ["2026-08-07T16:00:00.000Z", 900, 900, 200, 200, 700, 700]
    ]);
    expect(readLogStats(writer, { ...range, view: "usage" }).trend).toEqual(full.trend);

    const calendar = { ...range, calendar_tz: "Asia/Shanghai" };
    const calendarFull = readLogStats(writer, calendar);
    expect(calendarFull.trend).toEqual(full.trend);
    expect(calendarFull.daily_trend?.map((row) => [
      row.date, row.duration_p50_ms, row.duration_p95_ms,
      row.first_token_p50_ms, row.first_token_p95_ms,
      row.post_first_token_p50_ms, row.post_first_token_p95_ms
    ])).toEqual([
      ["2026-08-07", 100, 500, 60, 120, 100, 440],
      ["2026-08-08", 900, 900, 200, 200, 700, 700]
    ]);
    const calendarUsage = readLogStats(writer, { ...calendar, view: "usage" });
    expect(calendarUsage.trend).toEqual(calendarFull.trend);
    expect(calendarUsage.daily_trend).toEqual(calendarFull.daily_trend);
  });

  it("bounds pending work, removes queued cancellations and ignores a cancelled active result", async () => {
    const { logger } = await fixture();
    const activeController = new AbortController();
    const first = logger.statsAsync(range, activeController.signal);
    const firstRejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const queuedController = new AbortController();
    const queued = logger.statsAsync(range, queuedController.signal);
    const queuedRejected = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    const rest = Array.from({ length: 6 }, () => logger.statsAsync(range));
    await expect(logger.statsAsync(range)).rejects.toBeInstanceOf(LogStatsBusyError);
    queuedController.abort();
    activeController.abort();
    const replacement = logger.statsAsync({ ...range, view: "usage" });
    await Promise.all([firstRejected, queuedRejected]);
    for (const stats of await Promise.all(rest)) expect(stats.summary.requests).toBe(1);
    expect((await replacement).summary.requests).toBe(1);
    await expect(logger.statsAsync(range, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects pending work and waits for the worker on close", async () => {
    const { logger } = await fixture();
    const pending = [logger.statsAsync(range), logger.statsAsync(range)];
    const rejected = Promise.all(pending.map((query) => expect(query).rejects.toThrow("closed")));
    await logger.close();
    await rejected;
    await expect(logger.statsAsync(range)).rejects.toThrow("closed");
    await logger.close();
  });

  it.each([false, true])("waits for the actual statistics transaction before purging bodies (cancelled: %s)", async (cancelled) => {
    const { logger, writer } = await fixture(10_000);
    writer.exec("UPDATE request_logs SET incoming_request_body = 'saved body', body_status = 'present' WHERE id = 1");
    const controller = new AbortController();
    const stats = logger.statsAsync(range, controller.signal);
    const checked = cancelled ? expect(stats).rejects.toMatchObject({ name: "AbortError" }) : stats;
    if (cancelled) controller.abort();
    const purged = logger.purgeStoredBodies();
    expect(writer.prepare("SELECT incoming_request_body AS body FROM request_logs WHERE id = 1").get()?.body).toBe("saved body");
    await checked;
    await expect(Promise.resolve(purged)).resolves.toMatchObject({ rows_cleared: 1, row_count_before: 10_000, row_count_after: 10_000 });
    expect((await logger.statsAsync(range)).summary.requests).toBe(10_000);
  });

  it.each([false, true])("waits for statistics before automatic pruning (deferred: %s)", async (deferStoragePrune) => {
    const { logger: initial, databasePath } = await fixture(10_000);
    await initial.close();
    const logger = new RequestLogger(10, databasePath, { maxDatabaseBytes: 0, deferStoragePrune });
    cleanups.push(() => logger.close());
    const stats = logger.statsAsync(range);
    const pruned = new Promise<void>((resolve) => logger.addEventListener("storage-pruned", () => resolve(), { once: true }));
    logger.configure({ keepRecent: 10, maxDatabaseBytes: 1 });
    expect((await stats).summary.requests).toBe(10_000);
    await pruned;
    expect(logger.page({ limit: 10, offset: 0 }).all_total).toBe(1);
    expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
    expect((await logger.statsAsync(range)).summary.requests).toBe(1);
  });

  it("rejects pending maintenance on close without changing bodies", async () => {
    const { logger, writer } = await fixture();
    writer.exec("UPDATE request_logs SET incoming_request_body = 'saved body'");
    const stats = expect(logger.statsAsync(range)).rejects.toThrow("closed");
    const purged = expect(Promise.resolve(logger.purgeStoredBodies())).rejects.toThrow("closed");
    await logger.close();
    await Promise.all([stats, purged]);
    expect(writer.prepare("SELECT incoming_request_body AS body FROM request_logs").get()?.body).toBe("saved body");
  });

  it("reports SQL failures and recovers the read transaction for the next request", async () => {
    const { databasePath, writer } = await fixture();
    const reader = new LogStatsReader(databasePath);
    cleanups.push(() => reader.close());
    await reader.read(range);
    writer.exec("ALTER TABLE request_logs RENAME TO temporarily_unavailable_logs");
    await expect(reader.read(range)).rejects.toThrow("no such table");
    writer.exec("ALTER TABLE temporarily_unavailable_logs RENAME TO request_logs");
    expect((await reader.read(range)).summary.requests).toBe(1);
  });

  it("reports worker startup failure instead of falling back to the main thread", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-stats-missing-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const reader = new LogStatsReader(path.join(dir, "missing.sqlite"));
    cleanups.push(() => reader.close());
    await expect(reader.read(range)).rejects.toThrow(/unable to open database/i);
  });

  it("prewarms both read workers and still serves and closes them", async () => {
    const { logger } = await fixture();
    logger.prewarmReadWorkers();
    logger.prewarmReadWorkers();
    expect((await logger.statsAsync(range)).summary.requests).toBe(1);
    expect((await logger.pageAsync({ limit: 5, offset: 0, search: "fixture" })).total).toBe(1);
    await logger.close();
  });

  it("reports a missing database on the next read after a failed prewarm", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-stats-missing-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const reader = new LogStatsReader(path.join(dir, "missing.sqlite"));
    cleanups.push(() => reader.close());
    expect(() => reader.prewarm()).not.toThrow();
    await expect(reader.read(range)).rejects.toThrow(/unable to open database/i);
  });

  it("times out only the active query and resumes maintenance and searches after the worker exits", async () => {
    const { logger, writer } = await fixture();
    writer.exec("UPDATE request_logs SET incoming_request_body = 'saved body', body_status = 'present'");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deadline = expect(logger.statsAsync(range)).rejects.toThrow("deadline");
    const queuedStats = logger.statsAsync(range);
    const options = { limit: 10, offset: 0, search: "fixture" };
    const page = logger.pageAsync(options);
    const purge = logger.purgeStoredBodies();
    vi.advanceTimersByTime(60_000);
    const latePage = logger.pageAsync(options);
    const controller = new AbortController();
    const cancelled = expect(logger.pageAsync(options, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    expect(writer.prepare("SELECT incoming_request_body AS body FROM request_logs").get()?.body).toBe("saved body");
    vi.useRealTimers();
    await Promise.all([deadline, cancelled]);
    expect(await purge).toMatchObject({ rows_cleared: 1 });
    expect((await queuedStats).summary.requests).toBe(1);
    for (const result of await Promise.all([page, latePage])) expect(result.total).toBe(1);
    expect(writer.prepare("SELECT incoming_request_body AS body FROM request_logs").get()?.body).toBeNull();
  });

  it("closes automatic maintenance waiting behind a worker without touching stored rows", async () => {
    const { logger, writer } = await fixture(10_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stats = expect(logger.statsAsync(range)).rejects.toThrow("closed");
    logger.configure({ keepRecent: 10, maxDatabaseBytes: 1 });
    vi.advanceTimersByTime(0);
    await logger.close();
    await stats;
    expect(writer.prepare("SELECT COUNT(*) AS count FROM request_logs").get()?.count).toBe(10_000);
    expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
  });

  it("holds one snapshot while a separate connection changes the database", async () => {
    const { databasePath, writer } = await fixture();
    const reader = new DatabaseSync(databasePath, { readOnly: true });
    cleanups.push(() => reader.close());
    const prepare = reader.prepare.bind(reader);
    let changed = false;
    vi.spyOn(reader, "prepare").mockImplementation((sql) => {
      if (sql.includes("analytics_rows") && !changed) {
        changed = true;
        writer.exec("DELETE FROM request_logs");
      }
      return prepare(sql);
    });
    const snapshot = readLogStats(reader, { ...range, includeOverview: true });
    expect(changed).toBe(true);
    expect(snapshot.summary.requests).toBe(1);
    expect(snapshot.trend[0].requests).toBe(1);
    expect(snapshot.overview?.retained.summary.requests).toBe(1);
    expect(snapshot.retained_range.oldest_at).toBe(range.from);
    await nextTurn();
    expect(readLogStats(reader, range).summary.requests).toBe(0);
  });

  it("uses the route index for recent compact logs and index searches for retained bounds", async () => {
    const { writer } = await fixture(100);
    const recent = writer.prepare(
      "EXPLAIN QUERY PLAN SELECT id FROM request_logs WHERE route = ? ORDER BY id DESC LIMIT 200"
    ).all("compact");
    expect(recent.map((row) => row.detail).join("\n")).toContain("idx_request_logs_route_id");
    const bounds = writer.prepare(`EXPLAIN QUERY PLAN SELECT
      (SELECT MIN(time) FROM request_logs), (SELECT MAX(time) FROM request_logs)`
    ).all().map((row) => String(row.detail));
    expect(bounds.filter((detail) => detail.includes("SEARCH request_logs USING COVERING INDEX idx_request_logs_time"))).toHaveLength(2);
    expect(bounds.some((detail) => detail.includes("SCAN request_logs"))).toBe(false);
  });

  it("uses profile and scene indexes for recent rows", async () => {
    const { writer } = await fixture(100);
    const plan = (sql: string, ...params: string[]) => writer.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params).map((row) => String(row.detail)).join("\n");
    expect(plan("SELECT id FROM request_logs WHERE profile_id = ? ORDER BY id DESC LIMIT 200", "profile-a"))
      .toContain("idx_request_logs_profile_id");
    expect(plan("SELECT id FROM request_logs WHERE claude_scene = ? ORDER BY id DESC LIMIT 200", "default"))
      .toContain("idx_request_logs_scene_id");
  });

  it("reuses the retained overview aggregate across ranges and refreshes it after a write", async () => {
    const { logger, writer } = await fixture(10);
    const wide = await logger.statsAsync({ from: "2026-08-06T00:00:00.000Z", to: "2026-08-09T00:00:00.000Z", includeOverview: true });
    const narrow = await logger.statsAsync({ ...range, includeOverview: true });
    expect(wide.overview?.retained.summary.requests).toBe(10);
    expect(narrow.overview?.retained.summary.requests).toBe(10);

    writer.exec("UPDATE request_logs SET input_tokens = 99, total_tokens = 99 WHERE id = 1");
    const updated = await logger.statsAsync({ ...range, includeOverview: true });
    expect(updated.overview?.retained.summary).toMatchObject({ input_tokens: 189, total_tokens: 189 });
  });

  it("serves repeated reads while the database is unchanged and refreshes overview on every response", async () => {
    const { logger, writer } = await fixture(10);
    const first = await logger.statsAsync({ ...range, includeOverview: true });
    await nextTurn();
    const second = await logger.statsAsync({ ...range, includeOverview: true });
    expect(second.summary).toEqual(first.summary);
    expect(second.range.includeOverview).toBe(true);
    expect(second.overview?.retained.summary.requests).toBe(10);
    expect(second.generated_at >= first.generated_at).toBe(true);

    const page = { limit: 10, offset: 0 };
    const pageFirst = await logger.pageAsync(page);
    const pageSecond = await logger.pageAsync(page);
    expect(pageSecond).toEqual(pageFirst);

    writer.exec("UPDATE request_logs SET input_tokens = 99, total_tokens = 99 WHERE id = 1");
    const updated = await logger.statsAsync({ ...range, includeOverview: true });
    expect(updated.summary).toMatchObject({ input_tokens: 189, total_tokens: 189 });
    expect(updated.overview?.retained.summary).toMatchObject({ input_tokens: 189, total_tokens: 189 });
    const updatedPage = await logger.pageAsync(page);
    expect(updatedPage.logs.find((entry) => entry.request_id === "1")?.input_tokens).toBe(99);
  });

  it("serves filtered page reads while a long statistics query runs on the other lane", async () => {
    const { logger } = await fixture(120_000);
    // Warm both worker lanes so startup does not decide the ordering below.
    await logger.statsAsync({ from: "2026-08-01T00:00:00.000Z", to: "2026-08-02T00:00:00.000Z" });
    await logger.pageAsync({ limit: 5, offset: 0, search: "warmup-none" });
    let statsSettled = false;
    const stats = logger.statsAsync({ ...range, includeOverview: true, compare: "previous" })
      .finally(() => { statsSettled = true; });
    await nextTurn();
    const page = await logger.pageAsync({ limit: 6, offset: 0, search: "fixture" });
    expect(page.total).toBe(120_000);
    expect(statsSettled).toBe(false);
    expect((await stats).summary.requests).toBe(120_000);
  }, 20_000);
});
