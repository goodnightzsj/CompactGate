import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestLogger } from "../src/server/logger.js";
import type { RequestLogEntry } from "../src/shared/types.js";
import { groupTrend } from "../src/ui/analytics/analytics-data.js";
import { usageCsv } from "../src/ui/analytics/analytics-csv.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
});

describe("RequestLogger stats", () => {
  it.each([
    { values: [9007199254740991n, 1n], message: "safe integer range" },
    { values: [4611686018427387904n, 4611686018427387904n], message: "integer overflow" }
  ])("reports aggregate overflow explicitly and recovers after excluding it: $message", async ({ values, message }) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-stats-overflow-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const database = path.join(dir, "logs.sqlite");
    const logger = new RequestLogger(10, database);
    const db = new DatabaseSync(database);
    const range = { from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" };
    try {
      values.forEach((_, index) => logger.add(logEntry({ request_id: String(index) })));
      values.forEach((value, index) => db.prepare("UPDATE request_logs SET total_tokens = ? WHERE request_id = ?").run(value, String(index)));
      expect(() => logger.stats({ ...range, view: "usage" })).toThrow(message);
      await expect(logger.statsAsync({ ...range, view: "usage" })).rejects.toThrow(message);
      db.exec("UPDATE request_logs SET total_tokens = 1");
      expect(logger.stats({ ...range, includeOverview: true }).summary.total_tokens).toBe(2);
      expect((await logger.statsAsync({ ...range, view: "usage" })).summary.total_tokens).toBe(2);
    } finally { db.close(); await logger.close(); }
  });

  it.each([
    ["Asia/Kathmandu", "2026-11-17T18:15:00Z", 24, "2026-11-18"],
    ["Asia/Kolkata", "2026-11-17T18:30:00Z", 24, "2026-11-18"],
    ["America/New_York", "2026-03-08T05:00:00Z", 23, "2026-03-08"],
    ["America/New_York", "2026-11-01T04:00:00Z", 25, "2026-11-01"],
    ["Australia/Lord_Howe", "2026-04-04T13:00:00Z", 24.5, "2026-04-05"]
  ] as const)("keeps the SQLite summary, day table and CSV aligned in %s from %s", async (calendar_tz, start, hours, date) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-calendar-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(20, path.join(dir, "logs.sqlite"));
    const startMs = Date.parse(start);
    const nextMs = startMs + hours * 3_600_000;
    const toMs = nextMs + 48 * 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    try {
      for (const [time, total_tokens] of [[startMs - 1, 400], [startMs + 5 * 60_000, 23], [nextMs - 1, 7], [nextMs, 11], [toMs, 800]]) {
        logger.add(logEntry({ time: iso(time), request_id: String(time), total_tokens }));
      }
      const options = { from: iso(startMs), to: iso(toMs) };
      const legacy = logger.stats({ ...options, view: "usage" });
      expect(legacy).not.toHaveProperty("daily_trend");
      const overview = logger.stats({ from: iso(startMs - 86_400_000), to: iso(nextMs - 1), calendar_tz, includeOverview: true }).overview;
      expect(overview?.today.from).toBe(iso(startMs));
      expect(overview?.today.summary.total_tokens).toBe(23);
      const nextDate = iso(Date.parse(date) + 86_400_000).slice(0, 10);
      const lastDate = iso(Date.parse(date) + 2 * 86_400_000).slice(0, 10);
      const usage = await logger.statsAsync({ ...options, calendar_tz, view: "usage" });
      const full = logger.stats({ ...options, calendar_tz });
      expect(usage.daily_trend).toEqual(full.daily_trend);
      expect(usage.trend).toEqual(legacy.trend);
      expect(usage.summary).toEqual(legacy.summary);
      const days = groupTrend(usage, "day");
      expect(days.map(({ key, requests, total_tokens }) => [key, requests, total_tokens])).toEqual([
        [date, 2, 30], [nextDate, 1, 11], [lastDate, 0, 0]
      ]);
      const csvRows = usageCsv(days).trim().split("\n").slice(1).map(row => row.split(","));
      expect(csvRows.map(row => row[0])).toEqual([date, nextDate, lastDate]);
      expect(csvRows.reduce((total, row) => total + Number(row[1]), 0)).toBe(usage.summary.requests);
      expect(csvRows.reduce((total, row) => total + Number(row.at(-1)), 0)).toBe(usage.summary.total_tokens);
      expect(groupTrend(usage, "hour")).toEqual(groupTrend(legacy, "hour"));
    } finally { await logger.close(); }
  });

  it("counts provable historical components even when a stored total is zero", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-components-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));
    try {
      logger.add(logEntry({ time: "2026-08-07T01:00:00.000Z", cached_input_tokens: 12, reasoning_tokens: 4, total_tokens: 0 }));
      const { summary } = logger.stats({ from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T02:00:00.000Z" });
      expect(summary.total_tokens).toBe(16);
    } finally { await logger.close(); }
  });

  it("aggregates semantic result categories and folds legacy rows into the null bucket", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-result-category-stats-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(20, path.join(dir, "logs.sqlite"));
    try {
      logger.add(logEntry({ time: "2026-08-07T00:10:00.000Z", request_id: "ok", result_category: "success", total_tokens: 10, duration_ms: 100 }));
      logger.add(logEntry({ time: "2026-08-07T00:20:00.000Z", request_id: "limit", status: 429, stream_outcome: "upstream_http_error", result_category: "rate_limit", total_tokens: 0, duration_ms: 200 }));
      logger.add(logEntry({ time: "2026-08-07T00:30:00.000Z", request_id: "auth", status: 401, stream_outcome: "upstream_http_error", result_category: "auth", total_tokens: 0, duration_ms: 300 }));
      logger.add(logEntry({ time: "2026-08-07T00:40:00.000Z", request_id: "legacy", total_tokens: 0, duration_ms: 400 }));
      const stats = logger.stats({ from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T02:00:00.000Z" });
      expect(stats.by_result_category).toEqual([
        { category: null, requests: 1, error_requests: 0, total_tokens: 0, average_duration_ms: 400 },
        { category: "auth", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 300 },
        { category: "rate_limit", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 200 },
        { category: "success", requests: 1, error_requests: 0, total_tokens: 10, average_duration_ms: 100 }
      ]);
      expect(logger.stats({ from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T02:00:00.000Z", view: "usage" }))
        .not.toHaveProperty("by_result_category");
    } finally { await logger.close(); }
  });

  it("aggregates retained logs with the existing error, token, and model semantics", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-stats-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));

    try {
      logger.add(logEntry({
        time: "2026-08-07T00:15:00.000Z",
        request_id: "primary",
        route: "primary",
        source_model: "client-model",
        target_model: "routed-model",
        response_model: "upstream-model",
        response_model_source: "upstream",
        duration_ms: 101,
        first_token_ms: 51,
        input_tokens: 100,
        output_tokens: 20,
        cached_input_tokens: 40,
        total_tokens: 120
      }));
      logger.add(logEntry({
        time: "2026-08-07T01:15:00.000Z",
        request_id: "error",
        route: "compact",
        path: "/responses",
        status: 500,
        upstream_status: 500,
        stream_outcome: "upstream_http_error",
        error_summary: "upstream failed",
        duration_ms: 200
      }));
      logger.add(logEntry({
        time: "2026-08-07T01:45:00.000Z",
        request_id: "claude",
        route: "claude",
        path: "/v1/messages?beta=true",
        endpoint: "/messages",
        target_model: "claude-target",
        response_model_source: "target_fallback",
        duration_ms: 300,
        first_token_ms: 100,
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 20,
        reasoning_tokens: 3,
        additive_cached_input_tokens: true,
        total_tokens: 0,
        upstream_host: "claude.example"
      }));
      logger.add(logEntry({
        time: "2026-08-07T02:00:00.000Z",
        request_id: "exclusive-boundary"
      }));

      const stats = logger.stats({
        from: "2026-08-07T00:00:00.000Z",
        to: "2026-08-07T02:00:00.000Z",
        includeOverview: true
      });

      expect(stats.summary).toMatchObject({
        requests: 3,
        normal_requests: 2,
        error_requests: 1,
        usage_observed_requests: 2,
        input_tokens: 160,
        output_tokens: 25,
        cache_read_tokens: 70,
        cache_creation_tokens: 20,
        reasoning_tokens: 3,
        total_tokens: 185,
        average_duration_ms: 200.33333333333334,
        average_first_token_ms: 75.5,
        duration_p50_ms: 200,
        duration_p95_ms: 300,
        first_token_p50_ms: 51,
        first_token_p95_ms: 100,
        post_first_token_p50_ms: 50,
        post_first_token_p95_ms: 200,
        average_post_first_token_ms: 125,
        duration_samples: 3,
        first_token_samples: 2,
        post_first_token_samples: 2
      });
      expect(stats.trend.map((point) => [
        point.bucket_start,
        point.requests,
        point.error_requests,
        point.total_tokens
      ])).toEqual([
        ["2026-08-07T00:00:00.000Z", 1, 0, 120],
        ["2026-08-07T01:00:00.000Z", 2, 1, 65]
      ]);
      expect(stats.trend.map((point) => [point.bucket_start, point.average_post_first_token_ms])).toEqual([
        ["2026-08-07T00:00:00.000Z", 50],
        ["2026-08-07T01:00:00.000Z", 200]
      ]);
      expect(stats.by_route.map((row) => [row.route, row.requests])).toEqual([
        ["claude", 1],
        ["compact", 1],
        ["primary", 1]
      ]);
      expect(stats.by_host.map((row) => [row.host, row.requests, row.total_tokens])).toEqual([
        ["upstream.example", 2, 120],
        ["claude.example", 1, 65]
      ]);
      expect(stats.by_model).toEqual(expect.arrayContaining([
        expect.objectContaining({
          model: "upstream-model",
          requests: 1,
          input_tokens: 100,
          cache_read_tokens: 40,
          total_tokens: 120
        }),
        expect.objectContaining({
          model: "claude-target",
          requests: 1,
          input_tokens: 60,
          cache_read_tokens: 30,
          total_tokens: 65
        })
      ]));
      expect(stats.by_model.map((row) => [
        row.model, row.input_tokens, row.output_tokens, row.cache_read_tokens,
        row.cache_creation_tokens, row.reasoning_tokens, row.total_tokens
      ])).toEqual([
        [null, 0, 0, 0, 0, 0, 0],
        ["claude-target", 60, 5, 30, 20, 3, 65],
        ["upstream-model", 100, 20, 40, 0, 0, 120]
      ]);
      // Single-sample models have P50 = P95 = their only sample; the null
      // model group carries the 500 row's duration and no first-token sample.
      expect(stats.by_model.map((row) => [
        row.model, row.duration_p50_ms, row.duration_p95_ms, row.first_token_p50_ms, row.first_token_p95_ms,
        row.post_first_token_p50_ms, row.post_first_token_p95_ms
      ])).toEqual([
        [null, 200, 200, null, null, null, null],
        ["claude-target", 300, 300, 100, 100, 200, 200],
        ["upstream-model", 101, 101, 51, 51, 50, 50]
      ]);
      expect(stats.by_model.map((row) => [
        row.model, row.average_duration_ms, row.average_first_token_ms, row.average_post_first_token_ms
      ])).toEqual([
        [null, 200, null, null],
        ["claude-target", 300, 100, 200],
        ["upstream-model", 101, 51, 50]
      ]);
      expect(stats.by_model.map((row) => [
        row.model, row.duration_samples, row.first_token_samples, row.post_first_token_samples
      ])).toEqual([
        [null, 1, 0, 0],
        ["claude-target", 1, 1, 1],
        ["upstream-model", 1, 1, 1]
      ]);
      expect(stats.by_endpoint).toEqual(expect.arrayContaining([
        expect.objectContaining({ endpoint: "/v1/responses", requests: 1 }),
        expect.objectContaining({ endpoint: "/responses", requests: 1 }),
        expect.objectContaining({ endpoint: "/v1/messages", requests: 1 })
      ]));
      expect(stats.by_endpoint.map((row) => [
        row.endpoint, row.requests, row.duration_p50_ms, row.duration_p95_ms,
        row.first_token_p50_ms, row.first_token_p95_ms, row.post_first_token_p50_ms, row.post_first_token_p95_ms
      ])).toEqual([
        ["/responses", 1, 200, 200, null, null, null, null],
        ["/v1/messages", 1, 300, 300, 100, 100, 200, 200],
        ["/v1/responses", 1, 101, 101, 51, 51, 50, 50]
      ]);
      expect(stats.by_endpoint.map((row) => [
        row.endpoint, row.average_duration_ms, row.average_first_token_ms, row.average_post_first_token_ms,
        row.duration_samples, row.first_token_samples, row.post_first_token_samples
      ])).toEqual([
        ["/responses", 200, null, null, 1, 0, 0],
        ["/v1/messages", 300, 100, 200, 1, 1, 1],
        ["/v1/responses", 101, 51, 50, 1, 1, 1]
      ]);
      expect(stats.by_outcome).toEqual([
        { outcome: "success", requests: 2, error_requests: 0, total_tokens: 185, average_duration_ms: 200.5 },
        { outcome: "upstream_http_error", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 200 }
      ]);
      expect(stats.by_error).toEqual([
        { error_summary: "upstream failed", requests: 1, error_requests: 1, total_tokens: 0, average_duration_ms: 200 }
      ]);
      expect(stats.duration_histogram).toEqual([
        { min_ms: 0, max_ms: 100, requests: 0, error_requests: 0 },
        { min_ms: 100, max_ms: 300, requests: 2, error_requests: 1 },
        { min_ms: 300, max_ms: 1_000, requests: 1, error_requests: 0 },
        { min_ms: 1_000, max_ms: 3_000, requests: 0, error_requests: 0 },
        { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
        { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
        { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
      ]);
      expect(stats.slowest_requests.map((row) => [
        row.request_id, row.duration_ms, row.status, row.route, row.endpoint,
        row.response_model, row.first_token_ms, row.is_error
      ])).toEqual([
        ["claude", 300, 200, "claude", "/v1/messages", "claude-target", 100, false],
        ["error", 200, 500, "compact", "/responses", null, null, true],
        ["primary", 101, 200, "primary", "/v1/responses", "upstream-model", 51, false]
      ]);
      expect(stats.slowest_requests.map((row) => row.time)).toEqual([
        "2026-08-07T01:45:00.000Z",
        "2026-08-07T01:15:00.000Z",
        "2026-08-07T00:15:00.000Z"
      ]);
      expect(stats.first_token_histogram).toEqual([
        { min_ms: 0, max_ms: 100, requests: 1, error_requests: 0 },
        { min_ms: 100, max_ms: 300, requests: 1, error_requests: 0 },
        { min_ms: 300, max_ms: 1_000, requests: 0, error_requests: 0 },
        { min_ms: 1_000, max_ms: 3_000, requests: 0, error_requests: 0 },
        { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
        { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
        { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
      ]);
      expect(stats.slowest_first_token_requests.map((row) => [
        row.request_id, row.first_token_ms, row.duration_ms, row.status, row.route, row.endpoint, row.response_model, row.is_error
      ])).toEqual([
        ["claude", 100, 300, 200, "claude", "/v1/messages", "claude-target", false],
        ["primary", 51, 101, 200, "primary", "/v1/responses", "upstream-model", false]
      ]);
      expect(stats.post_first_token_histogram).toEqual([
        { min_ms: 0, max_ms: 100, requests: 1, error_requests: 0 },
        { min_ms: 100, max_ms: 300, requests: 1, error_requests: 0 },
        { min_ms: 300, max_ms: 1_000, requests: 0, error_requests: 0 },
        { min_ms: 1_000, max_ms: 3_000, requests: 0, error_requests: 0 },
        { min_ms: 3_000, max_ms: 10_000, requests: 0, error_requests: 0 },
        { min_ms: 10_000, max_ms: 30_000, requests: 0, error_requests: 0 },
        { min_ms: 30_000, max_ms: null, requests: 0, error_requests: 0 }
      ]);
      expect(stats.slowest_post_first_token_requests.map((row) => [
        row.request_id, row.duration_ms, row.first_token_ms, row.status, row.route, row.endpoint, row.response_model, row.is_error
      ])).toEqual([
        ["claude", 300, 100, 200, "claude", "/v1/messages", "claude-target", false],
        ["primary", 101, 51, 200, "primary", "/v1/responses", "upstream-model", false]
      ]);
      expect(stats.model_mappings).toEqual(expect.arrayContaining([
        expect.objectContaining({
          source_model: "client-model",
          target_model: "routed-model",
          response_model: "upstream-model",
          requests: 1
        })
      ]));
      expect(stats.retained_range).toEqual({
        oldest_at: "2026-08-07T00:15:00.000Z",
        newest_at: "2026-08-07T02:00:00.000Z"
      });
      expect(stats.overview?.today.summary.requests).toBe(3);
      expect(stats.overview?.retained.summary.requests).toBe(4);
      expect(stats.overview?.retained.summary.total_tokens).toBe(185);
    } finally {
      logger.close();
    }
  });

  it("anchors rolling metrics to generated time instead of the selected range", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-07T12:00:00.000Z"));
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-rolling-stats-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));

    try {
      logger.add(logEntry({
        time: "2026-08-07T11:55:00.000Z",
        request_id: "five-minute-boundary",
        duration_ms: 500,
        first_token_ms: 50,
        total_tokens: 50
      }));
      logger.add(logEntry({
        time: "2026-08-07T11:58:00.000Z",
        request_id: "five-minute-middle",
        duration_ms: 300,
        first_token_ms: 30,
        total_tokens: 100
      }));
      logger.add(logEntry({
        time: "2026-08-07T11:59:00.000Z",
        request_id: "one-minute-boundary",
        duration_ms: 200,
        first_token_ms: 20,
        total_tokens: 150
      }));
      logger.add(logEntry({
        time: "2026-08-07T11:59:30.000Z",
        request_id: "one-minute-middle",
        duration_ms: 100,
        first_token_ms: 10,
        total_tokens: 200
      }));
      logger.add(logEntry({
        time: "2026-08-07T12:00:00.000Z",
        request_id: "rolling-exclusive-boundary",
        total_tokens: 500
      }));

      const recentRange = logger.stats({
        from: "2026-08-07T11:58:00.000Z",
        to: "2026-08-07T12:00:00.000Z",
        includeOverview: true
      });
      const historicalRange = logger.stats({
        from: "2026-08-07T00:00:00.000Z",
        to: "2026-08-07T01:00:00.000Z",
        includeOverview: true
      });

      expect(recentRange.generated_at).toBe("2026-08-07T12:00:00.000Z");
      expect(recentRange.summary.requests).toBe(3);
      expect(historicalRange.summary.requests).toBe(0);
      expect(recentRange.overview?.recent).toEqual(historicalRange.overview?.recent);
      expect(recentRange.overview?.recent.one_minute).toMatchObject({
        requests: 2,
        total_tokens: 350
      });
      expect(recentRange.overview?.recent.five_minutes).toMatchObject({
        requests: 4,
        total_tokens: 500,
        average_rpm: 0.8,
        average_tpm: 100,
        duration_p50_ms: 200,
        duration_p95_ms: 500,
        first_token_p50_ms: 20,
        first_token_p95_ms: 50,
        post_first_token_p50_ms: 180,
        post_first_token_p95_ms: 450,
        average_post_first_token_ms: 247.5,
        duration_samples: 4,
        first_token_samples: 4,
        post_first_token_samples: 4
      });
    } finally {
      logger.close();
    }
  });

  it("counts a cache write reported by the non-additive dialect", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-stats-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));

    try {
      // OpenAI semantics: input_tokens already contains the cache, so the cache
      // is not added to the totals — but the write itself was still reported and
      // used to be dropped on the floor for this dialect.
      logger.add(logEntry({
        time: "2026-08-07T00:15:00.000Z",
        request_id: "openai-dialect",
        input_tokens: 50_100,
        output_tokens: 7,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 50_000,
        additive_cached_input_tokens: false,
        total_tokens: 50_107
      }));

      const stats = logger.stats({
        from: "2026-08-07T00:00:00.000Z",
        to: "2026-08-07T01:00:00.000Z",
        includeOverview: true
      });

      expect(stats.summary).toMatchObject({
        cache_creation_tokens: 50_000,
        // Unchanged: the write is a breakdown of the input, never an addition.
        input_tokens: 50_100,
        total_tokens: 50_107
      });
    } finally {
      logger.close();
    }
  });

  it("groups the full stats snapshot by upstream credential label in the full view only", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-credential-stats-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));
    try {
      logger.add(logEntry({ request_id: "c-1", key_name: "primary-a", total_tokens: 10, duration_ms: 100 }));
      logger.add(logEntry({ request_id: "c-2", key_name: "primary-a", status: 502, upstream_status: 502, error_summary: "upstream down", duration_ms: 300 }));
      logger.add(logEntry({ request_id: "c-3", route: "compact", key_name: null, total_tokens: 4, duration_ms: 50 }));
      const range = { from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" };
      const full = logger.stats(range);
      expect(full.by_credential).toEqual([
        { credential: "primary-a", requests: 2, error_requests: 1, total_tokens: 10, average_duration_ms: 200 },
        { credential: null, requests: 1, error_requests: 0, total_tokens: 4, average_duration_ms: 50 }
      ]);
      expect(logger.stats({ ...range, view: "usage" })).not.toHaveProperty("by_credential");
    } finally {
      await logger.close();
    }
  });

  it("returns only usage metrics for the usage view without changing their values", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-usage-stats-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));
    try {
      logger.add(logEntry({ input_tokens: 10, output_tokens: 5, total_tokens: 15 }));
      const range = { from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" };
      const full = logger.stats(range);
      const usage = logger.stats({ ...range, view: "usage" });
      expect(usage.view).toBe("usage");
      expect(full.summary).toMatchObject(usage.summary);
      expect(usage.trend).toEqual(full.trend);
      expect(usage.by_model).toEqual(full.by_model.map(({
        model, requests, error_requests, usage_observed_requests, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, reasoning_tokens, total_tokens,
        average_duration_ms, average_first_token_ms, average_post_first_token_ms, average_generation_tps
      }) => ({
        model, requests, error_requests, usage_observed_requests, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, reasoning_tokens, total_tokens,
        average_duration_ms, average_first_token_ms, average_post_first_token_ms, average_generation_tps
      })));
      // The token composition stays in the usage view; only percentiles and samples are stripped.
      expect(usage.by_model.map((row) => [
        row.model, row.input_tokens, row.output_tokens, row.cache_read_tokens,
        row.cache_creation_tokens, row.reasoning_tokens, row.total_tokens
      ])).toEqual([[null, 10, 5, 0, 0, 0, 15]]);
      for (const row of usage.by_model) {
        expect(row).not.toHaveProperty("duration_p50_ms");
        expect(row).not.toHaveProperty("duration_p95_ms");
        expect(row).not.toHaveProperty("first_token_p50_ms");
        expect(row).not.toHaveProperty("first_token_p95_ms");
        expect(row).not.toHaveProperty("post_first_token_p50_ms");
        expect(row).not.toHaveProperty("post_first_token_p95_ms");
        expect(row).not.toHaveProperty("generation_p50_tps");
        expect(row).not.toHaveProperty("generation_p95_tps");
        expect(row).not.toHaveProperty("duration_samples");
        expect(row).not.toHaveProperty("first_token_samples");
        expect(row).not.toHaveProperty("post_first_token_samples");
        expect(row).not.toHaveProperty("generation_samples");
      }
      expect(usage.by_endpoint).toEqual(full.by_endpoint.map(({
        endpoint, requests, error_requests, total_tokens, average_duration_ms, average_first_token_ms, average_post_first_token_ms
      }) => ({
        endpoint, requests, error_requests, total_tokens, average_duration_ms, average_first_token_ms, average_post_first_token_ms
      })));
      for (const row of usage.by_endpoint) {
        expect(row).not.toHaveProperty("duration_p50_ms");
        expect(row).not.toHaveProperty("duration_p95_ms");
        expect(row).not.toHaveProperty("first_token_p50_ms");
        expect(row).not.toHaveProperty("first_token_p95_ms");
        expect(row).not.toHaveProperty("post_first_token_p50_ms");
        expect(row).not.toHaveProperty("post_first_token_p95_ms");
        expect(row).not.toHaveProperty("duration_samples");
        expect(row).not.toHaveProperty("first_token_samples");
        expect(row).not.toHaveProperty("post_first_token_samples");
      }
      for (const field of ["by_host", "by_route", "by_status", "by_credential", "by_outcome", "by_result_category", "by_error", "search_recovery", "duration_histogram", "first_token_histogram", "post_first_token_histogram", "generation_tps_histogram", "slowest_requests", "slowest_first_token_requests", "slowest_post_first_token_requests", "slowest_generation_requests", "model_mappings"]) expect(usage).not.toHaveProperty(field);
      for (const field of ["duration_p50_ms", "duration_p95_ms", "first_token_p50_ms", "first_token_p95_ms", "post_first_token_p50_ms", "post_first_token_p95_ms", "generation_p50_tps", "generation_p95_tps", "duration_samples", "first_token_samples", "post_first_token_samples", "generation_samples"]) {
        expect(usage.summary).not.toHaveProperty(field);
      }
      // Averages stay in the usage summary, like average_duration_ms and average_first_token_ms.
      expect(usage.summary).toHaveProperty("average_post_first_token_ms", null);
      expect(usage.summary).toHaveProperty("average_generation_tps", null);
      expect(usage.overview).toBeNull();
    } finally {
      await logger.close();
    }
  });
});

function logEntry(overrides: Partial<RequestLogEntry>): RequestLogEntry {
  const time = overrides.time ?? "2026-08-07T00:00:00.000Z";
  return {
    time,
    completed_at: time,
    route: "primary",
    compaction_mode: null,
    compaction_detection_source: null,
    method: "POST",
    path: "/v1/responses",
    endpoint: "/responses",
    request_type: "http",
    reasoning_effort: null,
    request_summary: null,
    incoming_request_body: null,
    upstream_request_body: null,
    upstream_response_body: null,
    client_response_body: null,
    body_status: "none",
    compact_response_normalized: false,
    compact_response_normalize_reason: null,
    compact_response_synthetic_source: null,
    source_model: null,
    target_model: null,
    response_model: null,
    response_model_source: "unavailable",
    status: 200,
    upstream_status: 200,
    stream_terminal_event: null,
    client_disconnect_phase: "none",
    stream_outcome: "success",
    stream_oversized_event_count: 0,
    upstream_response_truncated: false,
    duration_ms: 10,
    first_token_ms: null,
    input_tokens: null,
    output_tokens: null,
    cached_input_tokens: null,
    cached_output_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
    reasoning_tokens: null,
    additive_cached_input_tokens: false,
    additive_cached_output_tokens: false,
    total_tokens: null,
    upstream_host: "upstream.example",
    user_agent: null,
    key_name: null,
    request_id: "request",
    error_summary: null,
    capture_path: null,
    capture_status: "none",
    ...overrides
  };
}
