import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  DecisionTraceCollector,
  MAX_DECISION_TRACE_EVENTS,
  readDecisionTrace,
  recordTraceResult,
  traceRecoveryAttempts,
  traceUpstreamResult
} from "../src/server/decision-trace.js";
import { RequestLogger } from "../src/server/logger.js";
import {
  captureBody,
  postJson,
  startApp,
  startUpstream,
  waitForLogEntry,
  writeJsonResponse
} from "./helpers/server-test-utils.js";
import { seedLegacyLogDatabase } from "./helpers/server-test-logs.js";

it("collects ordered events and keeps detail values bounded and redacted", () => {
  const trace = new DecisionTraceCollector(performance.now() - 5);
  trace.add("route", "route_classified", "路由 primary", {
    route: "primary",
    api_key: "sk-1234567890abcdef",
    nested: { hidden: true } as unknown as string,
    long: "x".repeat(400),
    count: 2
  });
  const finished = trace.finish();
  expect(finished).toMatchObject({ version: 1, dropped_events: 0 });
  expect(finished?.events).toHaveLength(1);
  const [event] = finished!.events;
  expect(event).toMatchObject({ seq: 1, stage: "route", outcome: "route_classified", summary: "路由 primary" });
  expect(event.at_ms).toBeGreaterThanOrEqual(0);
  expect(event.detail).toMatchObject({ route: "primary", api_key: "[redacted]", count: 2 });
  expect(String(event.detail?.long).length).toBeLessThanOrEqual(160);
  expect(event.detail).not.toHaveProperty("nested");
});

it("redacts secret-like text in result summaries", () => {
  const trace = new DecisionTraceCollector(performance.now());
  recordTraceResult(trace, {
    status: 502,
    streamOutcome: "upstream_http_error",
    errorSummary: "failed with sk-abcdef1234567890 and Bearer abcdefghijklmnop"
  }, performance.now());
  const event = trace.finish()!.events[0];
  expect(event.summary).toContain("[redacted]");
  expect(event.summary).not.toContain("sk-abcdef");
  expect(event.summary).not.toContain("abcdefghijklmnop");
});

it("records upstream results and recovery attempts with the shared helpers", () => {
  const trace = new DecisionTraceCollector(performance.now());
  traceRecoveryAttempts(trace, [
    { strategy: "cross_domain", status: 400, errorCode: "invalid_encrypted_content", compiled: { fidelity: "lossy" } },
    { strategy: "original", status: 200, errorCode: null, compiled: { fidelity: "exact" } }
  ]);
  traceUpstreamResult(trace, { status: 502, errorSummary: "upstream failed", firstTokenMs: null }, "upstream_http_error");
  traceUpstreamResult(trace, { status: 200, errorSummary: null, firstTokenMs: 42 }, "success");
  const events = trace.finish()!.events;
  expect(events.map((event) => [event.stage, event.outcome, event.summary])).toEqual([
    ["recovery", "recovery_attempt", "状态恢复：cross_domain"],
    ["recovery", "recovery_attempt", "状态恢复：original"],
    ["upstream", "upstream_result", "上游 502：upstream failed"],
    ["upstream", "upstream_result", "上游 200"]
  ]);
  expect(events[0].detail).toEqual({
    strategy: "cross_domain", status: 400, error_code: "invalid_encrypted_content", fidelity: "lossy"
  });
  expect(events[1].detail).toEqual({ strategy: "original", status: 200, error_code: null, fidelity: "exact" });
  expect(events[2].detail).toEqual({
    status: 502, stream_outcome: "upstream_http_error", first_token_ms: null, error: "upstream failed"
  });
  expect(events[3].detail).toEqual({ status: 200, stream_outcome: "success", first_token_ms: 42, error: null });
});

it("keeps the opening selection and the latest outcome when the timeline exceeds its bound", () => {
  const trace = new DecisionTraceCollector(performance.now());
  for (let index = 1; index <= MAX_DECISION_TRACE_EVENTS + 3; index += 1) {
    trace.add("upstream", "attempt_started", `event-${index}`);
  }
  const finished = trace.finish()!;
  expect(finished.events).toHaveLength(MAX_DECISION_TRACE_EVENTS);
  expect(finished.dropped_events).toBe(3);
  expect(finished.events[0].summary).toBe("event-1");
  expect(finished.events.at(-1)?.summary).toBe(`event-${MAX_DECISION_TRACE_EVENTS + 3}`);
  expect(trace.finish()).toEqual(finished);
});

it("reads stored traces tolerantly and rejects unknown stages", () => {
  expect(readDecisionTrace(null)).toBeNull();
  expect(readDecisionTrace("{not json")).toBeNull();
  expect(readDecisionTrace({ version: 2, events: [] })).toBeNull();
  expect(readDecisionTrace({
    version: 1,
    events: [{ seq: 1, at_ms: 0, stage: "mystery", outcome: "x", summary: "y" }]
  })).toBeNull();
  const parsed = readDecisionTrace(JSON.stringify({
    version: 1,
    events: [{ seq: 1, at_ms: 2, stage: "route", outcome: "route_classified", summary: "ok", detail: { a: 1 } }],
    dropped_events: 0
  }));
  expect(parsed?.events[0]).toMatchObject({ seq: 1, at_ms: 2, stage: "route", summary: "ok", detail: { a: 1 } });
});

it("migrates a legacy log database and reads legacy rows as untraced", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-trace-migration-"));
  const databasePath = path.join(dir, "logs.sqlite");
  seedLegacyLogDatabase(databasePath);
  const logger = new RequestLogger(10, databasePath);
  try {
    expect(logger.recent()[0].decision_trace).toBeNull();
  } finally {
    logger.close();
  }
  const db = new DatabaseSync(databasePath);
  try {
    const columns = db.prepare("PRAGMA table_info(request_logs)").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain("decision_trace");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("persists a decision timeline for a proxied Responses request", async () => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    writeJsonResponse(res, { id: "resp_synthetic", status: "completed", output: [] });
  });
  const app = await startApp(upstream.url, upstream.url, {
    primary: { base_url: upstream.url, api_key: "synthetic", api_key_env: "" }
  });
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello" });
  expect(response.status).toBe(200);
  await response.text();

  const entry = await waitForLogEntry(app.url, (item) => item.route === "primary" && item.status === 200);
  const trace = entry.decision_trace;
  expect(trace?.version).toBe(1);
  const stages = trace!.events.map((event) => event.stage);
  expect(stages).toEqual(expect.arrayContaining(["route", "profile", "protocol", "upstream", "result"]));
  expect(trace!.events.find((event) => event.stage === "profile")?.detail).toMatchObject({
    reason: expect.any(String)
  });
  expect(trace!.events.find((event) => event.stage === "upstream" && event.outcome === "upstream_result")?.detail)
    .toMatchObject({ status: 200 });
  expect(trace!.events.at(-1)).toMatchObject({ stage: "result", outcome: "completed" });

  const detailResponse = await fetch(`${app.url}/api/logs/${entry.request_id}`);
  expect(detailResponse.status).toBe(200);
  const detail = await detailResponse.json() as { decision_trace?: { events: Array<{ stage: string }> } };
  expect(detail.decision_trace?.events.length).toBe(trace!.events.length);
});

it("records Claude scene, credential and protocol stages", async () => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    writeJsonResponse(res, {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn"
    });
  });
  const app = await startApp(upstream.url, upstream.url, {
    claude: { primary: { base_url: upstream.url, api_key: "synthetic", api_key_env: "" } }
  });
  const response = await postJson(app.url, "/anthropic/v1/messages", {
    model: "synthetic",
    max_tokens: 20,
    messages: [{ role: "user", content: "hello" }]
  });
  expect(response.status).toBe(200);
  await response.text();

  const entry = await waitForLogEntry(app.url, (item) => item.route === "claude" && item.status === 200);
  const trace = entry.decision_trace!;
  expect(trace.events.map((event) => event.stage)).toEqual(
    expect.arrayContaining(["route", "credential", "protocol", "upstream", "result"])
  );
  expect(trace.events.find((event) => event.stage === "route")?.detail).toMatchObject({ route: "claude" });
  expect(trace.events.at(-1)).toMatchObject({ stage: "result", outcome: "completed" });
});
