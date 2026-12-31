import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RequestLogger } from "../src/server/logger.js";
import type { GenerationSample, RequestLogEntry } from "../src/shared/types.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function sample(outputTokens: number, durationMs: number): GenerationSample {
  return { first_output_ms: 0, duration_ms: durationMs, output_tokens: outputTokens };
}

function entry(overrides: Partial<RequestLogEntry> & { request_id: string }): RequestLogEntry {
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
    error_summary: null,
    capture_path: null,
    capture_status: "none",
    ...overrides
  };
}

// Eight rows across two UTC hours and two models. Rows 6 and 8 carry an invalid
// post-first-token tail (first token after completion) and invalid generation
// samples (duration below the 100ms minimum); row 7 is the valid zero-duration
// boundary with a 50 tok/s sample.
const ROWS: RequestLogEntry[] = [
  entry({ request_id: "r1", time: "2026-08-07T00:10:00.000Z", duration_ms: 100, first_token_ms: 10, response_model: "alpha", generation_sample: sample(10, 1000) }),
  entry({ request_id: "r2", time: "2026-08-07T00:20:00.000Z", duration_ms: 200, first_token_ms: 20, response_model: "alpha", generation_sample: sample(60, 1000) }),
  entry({ request_id: "r3", time: "2026-08-07T00:30:00.000Z", duration_ms: 300, first_token_ms: 30, response_model: "alpha", generation_sample: sample(30, 1000) }),
  entry({ request_id: "r4", time: "2026-08-07T00:40:00.000Z", duration_ms: 400, first_token_ms: 40, response_model: "alpha", generation_sample: null }),
  entry({ request_id: "r5", time: "2026-08-07T01:10:00.000Z", duration_ms: 500, first_token_ms: 60, response_model: "beta", generation_sample: sample(120, 1000) }),
  entry({ request_id: "r6", time: "2026-08-07T01:20:00.000Z", duration_ms: 50, first_token_ms: 80, response_model: "beta", generation_sample: sample(0, 50) }),
  entry({ request_id: "r7", time: "2026-08-07T01:30:00.000Z", duration_ms: 0, first_token_ms: 0, response_model: "beta", generation_sample: sample(5, 100) }),
  entry({ request_id: "r8", time: "2026-08-07T01:40:00.000Z", duration_ms: 50, first_token_ms: 80, response_model: "beta", generation_sample: null })
];

const RANGE = { from: "2026-08-07T00:00:00.000Z", to: "2026-08-07T02:00:00.000Z" };

async function openLogger(): Promise<RequestLogger> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-percentiles-"));
  const logger = new RequestLogger(50, path.join(dir, "logs.sqlite"));
  cleanup.push(async () => {
    await logger.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const row of ROWS) logger.add(row);
  return logger;
}

describe("log analytics percentile queries", () => {
  it("reads all four range percentiles from one scan", async () => {
    const logger = await openLogger();
    const stats = logger.stats(RANGE);
    expect({
      duration: [stats.summary.duration_p50_ms, stats.summary.duration_p95_ms, stats.summary.duration_samples],
      firstToken: [stats.summary.first_token_p50_ms, stats.summary.first_token_p95_ms, stats.summary.first_token_samples],
      postFirstToken: [stats.summary.post_first_token_p50_ms, stats.summary.post_first_token_p95_ms, stats.summary.post_first_token_samples],
      generation: [stats.summary.generation_p50_tps, stats.summary.generation_p95_tps, stats.summary.generation_samples]
    }).toEqual({
      duration: [100, 500, 8],
      firstToken: [30, 80, 8],
      postFirstToken: [180, 440, 6],
      generation: [50, 120, 5]
    });
  });

  it("partitions the same percentiles by model and by endpoint", async () => {
    const logger = await openLogger();
    const stats = logger.stats(RANGE);
    const byModel = Object.fromEntries(stats.by_model.map((row) => [row.model, row]));
    expect(byModel.alpha).toMatchObject({
      duration_p50_ms: 200, duration_p95_ms: 400, duration_samples: 4,
      first_token_p50_ms: 20, first_token_p95_ms: 40, first_token_samples: 4,
      post_first_token_p50_ms: 180, post_first_token_p95_ms: 360, post_first_token_samples: 4,
      generation_p50_tps: 30, generation_p95_tps: 60, generation_samples: 3
    });
    expect(byModel.beta).toMatchObject({
      duration_p50_ms: 50, duration_p95_ms: 500, duration_samples: 4,
      first_token_p50_ms: 60, first_token_p95_ms: 80, first_token_samples: 4,
      post_first_token_p50_ms: 0, post_first_token_p95_ms: 440, post_first_token_samples: 2,
      generation_p50_tps: 50, generation_p95_tps: 120, generation_samples: 2
    });
    // One endpoint holds the whole range, so its percentiles equal the summary.
    expect(stats.by_endpoint).toHaveLength(1);
    expect(stats.by_endpoint[0]).toMatchObject({
      endpoint: "/v1/responses",
      duration_p50_ms: stats.summary.duration_p50_ms,
      duration_p95_ms: stats.summary.duration_p95_ms,
      duration_samples: stats.summary.duration_samples,
      first_token_p50_ms: stats.summary.first_token_p50_ms,
      first_token_p95_ms: stats.summary.first_token_p95_ms,
      post_first_token_p50_ms: stats.summary.post_first_token_p50_ms,
      post_first_token_p95_ms: stats.summary.post_first_token_p95_ms
    });
  });

  it("carries exact hourly and daily trend percentiles", async () => {
    const logger = await openLogger();
    const stats = logger.stats({ ...RANGE, calendar_tz: "UTC" });
    expect(stats.trend.map((point) => ({
      bucket: point.bucket_start,
      duration: [point.duration_p50_ms, point.duration_p95_ms],
      firstToken: [point.first_token_p50_ms, point.first_token_p95_ms],
      postFirstToken: [point.post_first_token_p50_ms, point.post_first_token_p95_ms],
      generation: [point.generation_p50_tps, point.generation_p95_tps]
    }))).toEqual([
      {
        bucket: "2026-08-07T00:00:00.000Z",
        duration: [200, 400], firstToken: [20, 40], postFirstToken: [180, 360], generation: [30, 60]
      },
      {
        bucket: "2026-08-07T01:00:00.000Z",
        duration: [50, 500], firstToken: [60, 80], postFirstToken: [0, 440], generation: [50, 120]
      }
    ]);
    expect(stats.daily_trend?.find((day) => day.date === "2026-08-07")).toMatchObject({
      duration_p50_ms: 100, duration_p95_ms: 500,
      first_token_p50_ms: 30, first_token_p95_ms: 80,
      post_first_token_p50_ms: 180, post_first_token_p95_ms: 440,
      generation_p50_tps: 50, generation_p95_tps: 120
    });
  });

  it("keeps fractional generation-rate percentiles instead of nulling reals", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-percentiles-"));
    const logger = new RequestLogger(50, path.join(dir, "logs.sqlite"));
    cleanup.push(async () => {
      await logger.close();
      await rm(dir, { recursive: true, force: true });
    });
    logger.add(entry({
      request_id: "frac",
      time: "2026-08-07T00:30:00.000Z",
      response_model: "alpha",
      generation_sample: sample(1234, 5000)
    }));
    const stats = logger.stats({ ...RANGE, calendar_tz: "UTC" });
    expect(stats.summary.generation_p50_tps).toBeCloseTo(246.8);
    expect(stats.summary.generation_p95_tps).toBeCloseTo(246.8);
    expect(stats.by_model[0].generation_p50_tps).toBeCloseTo(246.8);
    expect(stats.trend[0].generation_p50_tps).toBeCloseTo(246.8);
    expect(stats.daily_trend?.[0].generation_p50_tps).toBeCloseTo(246.8);
  });

  it("ranks the slowest requests per metric with its own validity and direction", async () => {
    const logger = await openLogger();
    const stats = logger.stats(RANGE);
    expect(stats.slowest_requests.map((row) => row.request_id)).toEqual(["r5", "r4", "r3", "r2", "r1"]);
    expect(stats.slowest_first_token_requests.map((row) => row.request_id)).toEqual(["r8", "r6", "r5", "r4", "r3"]);
    expect(stats.slowest_post_first_token_requests.map((row) => row.request_id)).toEqual(["r5", "r4", "r3", "r2", "r1"]);
    expect(stats.slowest_generation_requests.map((row) => [row.request_id, row.generation_tps])).toEqual([
      ["r1", 10], ["r3", 30], ["r7", 50], ["r2", 60], ["r5", 120]
    ]);
  });
});
