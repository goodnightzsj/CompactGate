import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { CaptureSerializedBody, StudioSnapshotEvent } from "../src/shared/types.js";
import { decodeCaptureBody } from "../src/server/capture-body-decode.js";
import { DebugCaptureWriter } from "../src/server/debug-capture.js";
import { persistCapture } from "../src/server/proxy-support.js";
import {
  captureBody,
  cleanup,
  cleanupEnvKeys,
  fetchLogPage,
  fetchRecentLogs,
  postJson,
  openSseStream,
  readLatestLogBodyFields,
  readLogCount,
  seedLegacyLogDatabase,
  sendCompactRequest,
  setEnv,
  startApp,
  startAppInDir,
  startClaudeUpstream,
  startJsonUpstream,
  startUpstream,
  waitForCaptureRecords,
  writeJsonResponse
} from "./helpers/server-test-utils.js";

function startClaudeJsonUpstream(body: unknown, status = 200) {
  return startClaudeUpstream(async (req, res) => {
    await captureBody(req);
    writeJsonResponse(res, body, status);
  });
}

describe("CompactGate logs and capture", () => {
  it("notifies connected Studios after deferred database body pruning", async () => {
    const upstream = await startJsonUpstream({ ok: true });
    const app = await startApp(upstream.url, upstream.url, {
      logging: { persist_body: true, max_database_bytes: 120 * 1024 }
    });
    const stream = await openSseStream(`${app.url}/api/events`);
    await stream.waitForEvent("snapshot");
    await postJson(app.url, "/v1/responses/compact", { model: "synthetic", input: "x".repeat(128 * 1024) });
    const snapshot = await stream.waitForEvent("snapshot") as StudioSnapshotEvent;
    expect(snapshot).toMatchObject({ logs_invalidated: true });
    expect(snapshot.log_page.logs[0]?.body_status).toBe("purged");
    expect(snapshot.log_page.total).toBe(1);
  });

  it("does not build debug capture records when capture is disabled", async () => {
    let built = false;
    await persistCapture(DebugCaptureWriter.fromEnv(), () => {
      built = true;
      throw new Error("Capture record should not be built when capture is disabled.");
    });

    expect(built).toBe(false);
  });

  it("does not persist raw request and response bodies by default", async () => {
    const primary = await startUpstream((_req, res) => res.end("{}"));
    const compact = await startJsonUpstream({ ok: true });
    const app = await startApp(primary.url, compact.url);

    await postJson(app.url, "/v1/responses/compact", {
      model: "gpt-5.4",
      input: "sensitive prompt"
    });

    expect(readLatestLogBodyFields(path.join(app.dir, "compactgate-logs.sqlite"))).toEqual({
      incoming_request_body: null,
      upstream_request_body: null,
      upstream_response_body: null,
      client_response_body: null
    });
  });

  it("persists compact request body content without returning it in recent log payloads", async () => {
    const primary = await startUpstream((_req, res) => res.end("{}"));
    const compact = await startJsonUpstream({ ok: true });
    const app = await startApp(primary.url, compact.url, {
      logging: { persist_body: true },
      primary: { model_override: "gpt-5.4" }
    });

    await postJson(app.url, "/v1/responses/compact", {
      model: "gpt-5.4",
      input: "sensitive prompt"
    }, {
      "user-agent": "CompactGateTest/1.0"
    });

    const [entry] = await fetchRecentLogs(app.url);

    expect(entry).toMatchObject({
      route: "compact",
      status: 200,
      source_model: "gpt-5.4",
      target_model: "gpt-5.4-openai-compact",
      user_agent: "CompactGateTest/1.0",
      incoming_request_body: null,
      upstream_request_body: null,
      upstream_response_body: null,
      client_response_body: null,
      compact_response_normalized: true,
      compact_response_normalize_reason: "missing_compaction_output",
      compact_response_synthetic_source: "request_input"
    });

    const persistedBodies = readLatestLogBodyFields(path.join(app.dir, "compactgate-logs.sqlite"));
    expect(persistedBodies.incoming_request_body).toContain("sensitive prompt");
    expect(persistedBodies.upstream_request_body).toContain("sensitive prompt");
    expect(persistedBodies.upstream_request_body).toContain("gpt-5.4-openai-compact");
    expect(persistedBodies.upstream_response_body).toBe(JSON.stringify({ ok: true }));
    // 方案 B:客户端透明收原始上游流,client_response_body 为空。
    expect(persistedBodies.client_response_body).toBeNull();
  });

  it("audits normalized compact responses with upstream and client bodies", async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    setEnv("COMPACTGATE_CAPTURE_DIR", captureDir);
    const summaryText = [
      "- Audit summary from a non-standard compact response.",
      "- CompactGate should return this as local compaction state.",
      "- Logs should preserve both upstream and client response bodies."
    ].join("\n");
    const primary = await startUpstream((_req, res) => res.end("{}"));
    const compact = await startJsonUpstream({
      id: "resp_audit_normalized",
      object: "response",
      output_text: summaryText
    });
    const app = await startApp(primary.url, compact.url, {
      logging: { persist_body: true }
    });

    const response = await postJson(app.url, "/v1/responses/compact", {
      model: "gpt-5.5",
      input: "audit normalized compact response"
    });

    // 方案 B:客户端收原始上游 JSON(非归一化)。
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ object: "response", output_text: summaryText });

    const [entry] = await fetchRecentLogs(app.url);
    expect(entry).toMatchObject({
      compact_response_normalized: true,
      compact_response_normalize_reason: "missing_compaction_output",
      compact_response_synthetic_source: "upstream_response",
      response_model: null,
      response_model_source: "target_fallback",
      stream_oversized_event_count: 0,
      upstream_response_body: null,
      client_response_body: null
    });

    const persistedBodies = readLatestLogBodyFields(path.join(app.dir, "compactgate-logs.sqlite"));
    // 方案 B:客户端透明收原始上游流,upstream_response_body 为原始上游,client_response_body 为空。
    expect(persistedBodies.upstream_response_body).toContain('"object":"response"');
    expect(persistedBodies.client_response_body).toBeNull();

    const [capture] = await waitForCaptureRecords(captureDir, 1);
    expect(capture).toMatchObject({
      route: "compact",
      compact_response_normalized: true,
      compact_response_normalize_reason: "missing_compaction_output",
      compact_response_synthetic_source: "upstream_response",
      response_model: null,
      response_model_source: "target_fallback",
      stream_oversized_event_count: 0
    });
    expect(capturedText(capture.upstream_response)).toContain('"object":"response"');
    // 方案 B:无独立客户端响应体(透明转发),capture 的 client_response 为空。
    expect(capture.client_response).toBeNull();
  });

  it("returns faceted route, status, and host counts with upstream error summaries", async () => {
    const primary = await startJsonUpstream({ ok: true });
    const compact = await startJsonUpstream({
      error: {
        message: "bad compact model",
        type: "invalid_request_error"
      }
    }, 400);
    const claude = await startClaudeJsonUpstream({
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 }
    });
    const app = await startApp(primary.url, compact.url, {
      claude: {
        base_url: claude.url,
        api_key: "saved-claude-token"
      }
    });

    const primaryResponse = await postJson(app.url, "/v1/responses", {
      model: "gpt-5.5",
      input: "do not expose"
    });
    expect(primaryResponse.status).toBe(200);
    await primaryResponse.text();

    const compactResponse = await postJson(app.url, "/v1/responses/compact", {
      model: "gpt-5.5",
      input: "do not expose"
    });
    expect(compactResponse.status).toBe(400);
    await compactResponse.text();

    const claudeResponse = await postJson(
      app.url,
      "/anthropic/v1/messages",
      {
        model: "claude-opus-4-8",
        messages: [{ role: "user", content: "do not expose" }]
      },
      {
        "anthropic-version": "2023-06-01"
      }
    );
    expect(claudeResponse.status).toBe(200);
    await claudeResponse.text();

    const allPage = await fetchLogPage(app.url);
    expect(allPage.total).toBe(3);
    expect(allPage.counts).toEqual({
      all: 3,
      primary: 1,
      compact: 1,
      claude: 1
    });
    expect(allPage.status_counts).toEqual({
      all: 3,
      normal: 2,
      error: 1
    });

    const errorPage = await fetchLogPage(app.url, "?status=error");
    expect(errorPage.logs).toHaveLength(1);
    expect(errorPage.logs[0]).toMatchObject({
      route: "compact",
      status: 400,
      upstream_status: 400,
      stream_outcome: "upstream_http_error",
      error_summary: "Upstream returned HTTP 400: bad compact model (invalid_request_error)",
      request_summary: "input text"
    });
    expect(errorPage.counts).toEqual({
      all: 1,
      primary: 0,
      compact: 1,
      claude: 0
    });
    expect(errorPage.status_counts).toEqual({
      all: 3,
      normal: 2,
      error: 1
    });
    expect(errorPage.host_counts).toEqual([
      {
        host: new URL(compact.url).host,
        total: 1,
        primary: 0,
        compact: 1,
        claude: 0
      }
    ]);

    const primaryHostParams = new URLSearchParams({ host: new URL(primary.url).host });
    const primaryHostPage = await fetchLogPage(app.url, `?${primaryHostParams.toString()}`);
    expect(primaryHostPage.logs).toHaveLength(1);
    expect(primaryHostPage.counts).toEqual({
      all: 1,
      primary: 1,
      compact: 0,
      claude: 0
    });
    expect(primaryHostPage.status_counts).toEqual({
      all: 1,
      normal: 1,
      error: 0
    });
    expect(primaryHostPage.host_counts.map((entry) => entry.host).sort()).toEqual(
      [new URL(primary.url).host, new URL(compact.url).host, new URL(claude.url).host].sort()
    );

    const normalPrimaryHostParams = new URLSearchParams({
      status: "normal",
      host: new URL(primary.url).host
    });
    const normalPrimaryHostPage = await fetchLogPage(
      app.url,
      `?${normalPrimaryHostParams.toString()}`
    );
    expect(normalPrimaryHostPage.logs).toHaveLength(1);
    expect(normalPrimaryHostPage.counts).toEqual({
      all: 1,
      primary: 1,
      compact: 0,
      claude: 0
    });
    expect(normalPrimaryHostPage.host_counts.map((entry) => entry.host).sort()).toEqual(
      [new URL(primary.url).host, new URL(claude.url).host].sort()
    );
    expect(JSON.stringify(allPage)).not.toContain("do not expose");
    expect(primaryHostPage.logs[0]).toMatchObject({
      incoming_request_body: null,
      upstream_request_body: null,
      upstream_response_body: null
    });
  });

  it("filters log pages by exact effective response model and the unknown group", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, upstream_host, request_id,
          source_model, target_model, response_model, response_model_source
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, 1, ?, ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 200, "a.example", "rm-1", "gpt-src", "gpt-a", "gpt-a", "upstream");
      insert.run(now, "primary", 200, "a.example", "rm-2", "gpt-src", "gpt-a", "gpt-a", "upstream");
      insert.run(now, "compact", 502, "b.example", "rm-3", "gpt-src", "gpt-b", "gpt-b", "upstream");
      insert.run(now, "claude", 200, "c.example", "rm-4", "claude-src", "claude-x", null, "unavailable");
      insert.run(now, "primary", 200, "a.example", "rm-5", "gpt-src", "gpt-target-fallback", "gpt-target-fallback", "target_fallback");
    } finally {
      db.close();
    }

    const exact = await fetchLogPage(app.url, `?${new URLSearchParams({ response_model: "gpt-a" })}`);
    expect(exact.logs.map((entry) => entry.request_id).sort()).toEqual(["rm-1", "rm-2"]);
    expect(exact.total).toBe(2);
    expect(exact.counts).toEqual({ all: 2, primary: 2, compact: 0, claude: 0 });
    expect(exact.status_counts).toEqual({ all: 2, normal: 2, error: 0 });
    expect(exact.host_counts.map((entry) => entry.host)).toEqual(["a.example"]);
    const allModels = [
      { model: "gpt-a", total: 2 },
      { model: "gpt-b", total: 1 },
      { model: "gpt-target-fallback", total: 1 },
      { model: null, total: 1 }
    ];
    expect(exact.model_counts).toEqual(allModels);
    expect((await fetchLogPage(app.url)).model_counts).toEqual(allModels);
    expect((await fetchLogPage(app.url, "?status=error")).model_counts).toEqual([{ model: "gpt-b", total: 1 }]);

    const fallback = await fetchLogPage(app.url, `?${new URLSearchParams({ response_model: "gpt-target-fallback" })}`);
    expect(fallback.logs.map((entry) => entry.request_id)).toEqual(["rm-5"]);

    const unknown = await fetchLogPage(app.url, "?response_model=");
    expect(unknown.logs.map((entry) => entry.request_id)).toEqual(["rm-4"]);
    expect(unknown.counts).toEqual({ all: 1, primary: 0, compact: 0, claude: 1 });
    expect(unknown.model_counts).toEqual(allModels);

    const combined = await fetchLogPage(app.url, `?${new URLSearchParams({ response_model: "gpt-a", status: "error" })}`);
    expect(combined.total).toBe(0);
    expect(combined.model_counts).toEqual([{ model: "gpt-b", total: 1 }]);
    const tooLong = await fetch(app.url + `/api/logs/recent?${new URLSearchParams({ response_model: "x".repeat(8193) })}`);
    expect(tooLong.status).toBe(400);
  });

  it("filters log pages by upstream credential label and the unlabeled group", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, upstream_host, request_id, key_name
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, 1, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 200, "a.example", "kn-1", "primary-a");
      insert.run(now, "primary", 502, "a.example", "kn-2", "primary-a");
      insert.run(now, "claude", 200, "c.example", "kn-3", "claude-b");
      insert.run(now, "compact", 200, "b.example", "kn-4", null);
    } finally {
      db.close();
    }

    const labeled = await fetchLogPage(app.url, `?${new URLSearchParams({ key_name: "primary-a" })}`);
    expect(labeled.logs.map((entry) => entry.request_id).sort()).toEqual(["kn-1", "kn-2"]);
    expect(labeled.total).toBe(2);
    expect(labeled.counts).toEqual({ all: 2, primary: 2, compact: 0, claude: 0 });
    expect(labeled.status_counts).toEqual({ all: 2, normal: 1, error: 1 });
    expect(labeled.host_counts.map((entry) => entry.host)).toEqual(["a.example"]);

    const unlabeled = await fetchLogPage(app.url, "?key_name=");
    expect(unlabeled.logs.map((entry) => entry.request_id)).toEqual(["kn-4"]);
    expect(unlabeled.counts).toEqual({ all: 1, primary: 0, compact: 1, claude: 0 });

    const combined = await fetchLogPage(app.url, `?${new URLSearchParams({ key_name: "primary-a", status: "error" })}`);
    expect(combined.logs.map((entry) => entry.request_id)).toEqual(["kn-2"]);
    const tooLong = await fetch(app.url + `/api/logs/recent?${new URLSearchParams({ key_name: "x".repeat(8193) })}`);
    expect(tooLong.status).toBe(400);
  });

  it("filters log pages by minimum and maximum request durations", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, upstream_host, request_id
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 200, 120, "a.example", "md-1");
      insert.run(now, "primary", 200, 1000, "a.example", "md-2");
      insert.run(now, "claude", 502, 8000, "c.example", "md-3");
    } finally {
      db.close();
    }

    const slow = await fetchLogPage(app.url, "?min_duration_ms=1000");
    expect(slow.logs.map((entry) => entry.request_id).sort()).toEqual(["md-2", "md-3"]);
    expect(slow.total).toBe(2);
    expect(slow.counts).toEqual({ all: 2, primary: 1, compact: 0, claude: 1 });
    expect(slow.status_counts).toEqual({ all: 2, normal: 1, error: 1 });
    expect(slow.host_counts.map((entry) => entry.host).sort()).toEqual(["a.example", "c.example"]);

    const slowErrors = await fetchLogPage(app.url, "?min_duration_ms=1000&status=error");
    expect(slowErrors.logs.map((entry) => entry.request_id)).toEqual(["md-3"]);

    const fast = await fetchLogPage(app.url, "?max_duration_ms=1000");
    expect(fast.logs.map((entry) => entry.request_id)).toEqual(["md-1"]);
    expect(fast.total).toBe(1);
    expect(fast.status_counts).toEqual({ all: 1, normal: 1, error: 0 });

    const bounded = await fetchLogPage(app.url, "?min_duration_ms=1000&max_duration_ms=8000");
    expect(bounded.logs.map((entry) => entry.request_id)).toEqual(["md-2"]);
    expect(bounded.total).toBe(1);
    expect(bounded.counts).toEqual({ all: 1, primary: 1, compact: 0, claude: 0 });

    for (const bad of ["0", "abc", "-5", "1.5"]) {
      for (const name of ["min_duration_ms", "max_duration_ms"]) {
        const response = await fetch(`${app.url}/api/logs/recent?${name}=${bad}`);
        expect(response.status).toBe(400);
        await response.arrayBuffer();
      }
    }
  });

  it("filters log pages by minimum and maximum first-token latency", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 200, 120, 200, "a.example", "ft-1");
      insert.run(now, "primary", 200, 1000, 1000, "a.example", "ft-2");
      insert.run(now, "claude", 502, 8000, 8000, "c.example", "ft-3");
      insert.run(now, "primary", 200, 500, null, "a.example", "ft-4");
    } finally {
      db.close();
    }

    const slowStart = await fetchLogPage(app.url, "?min_first_token_ms=1000");
    expect(slowStart.logs.map((entry) => entry.request_id).sort()).toEqual(["ft-2", "ft-3"]);
    expect(slowStart.total).toBe(2);
    expect(slowStart.counts).toEqual({ all: 2, primary: 1, compact: 0, claude: 1 });
    expect(slowStart.status_counts).toEqual({ all: 2, normal: 1, error: 1 });
    expect(slowStart.host_counts.map((entry) => entry.host).sort()).toEqual(["a.example", "c.example"]);

    const slowErrors = await fetchLogPage(app.url, "?min_first_token_ms=1000&status=error");
    expect(slowErrors.logs.map((entry) => entry.request_id)).toEqual(["ft-3"]);

    const fastStart = await fetchLogPage(app.url, "?max_first_token_ms=1000");
    expect(fastStart.logs.map((entry) => entry.request_id)).toEqual(["ft-1"]);
    expect(fastStart.total).toBe(1);

    const bounded = await fetchLogPage(app.url, "?min_first_token_ms=1000&max_first_token_ms=8000");
    expect(bounded.logs.map((entry) => entry.request_id)).toEqual(["ft-2"]);
    expect(bounded.total).toBe(1);
    expect(bounded.counts).toEqual({ all: 1, primary: 1, compact: 0, claude: 0 });

    const combined = await fetchLogPage(app.url, "?min_duration_ms=1000&max_first_token_ms=8000");
    expect(combined.logs.map((entry) => entry.request_id)).toEqual(["ft-2"]);

    for (const bad of ["0", "abc", "-5", "1.5"]) {
      for (const name of ["min_first_token_ms", "max_first_token_ms"]) {
        const response = await fetch(`${app.url}/api/logs/recent?${name}=${bad}`);
        expect(response.status).toBe(400);
        await response.arrayBuffer();
      }
    }
  });

  it("filters log pages by minimum and maximum post-first-token latency", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, first_token_ms, upstream_host, request_id
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 200, 600, 200, "a.example", "pt-1");
      insert.run(now, "primary", 200, 2000, 500, "a.example", "pt-2");
      insert.run(now, "claude", 502, 9000, 1000, "c.example", "pt-3");
      insert.run(now, "primary", 200, 500, null, "a.example", "pt-4");
      insert.run(now, "primary", 200, 100, 300, "a.example", "pt-5");
    } finally {
      db.close();
    }

    const slowTail = await fetchLogPage(app.url, "?min_post_first_token_ms=1500");
    expect(slowTail.logs.map((entry) => entry.request_id).sort()).toEqual(["pt-2", "pt-3"]);
    expect(slowTail.total).toBe(2);
    expect(slowTail.counts).toEqual({ all: 2, primary: 1, compact: 0, claude: 1 });
    expect(slowTail.status_counts).toEqual({ all: 2, normal: 1, error: 1 });
    expect(slowTail.host_counts.map((entry) => entry.host).sort()).toEqual(["a.example", "c.example"]);

    const slowErrors = await fetchLogPage(app.url, "?min_post_first_token_ms=1500&status=error");
    expect(slowErrors.logs.map((entry) => entry.request_id)).toEqual(["pt-3"]);

    const fastTail = await fetchLogPage(app.url, "?max_post_first_token_ms=1500");
    expect(fastTail.logs.map((entry) => entry.request_id)).toEqual(["pt-1"]);
    expect(fastTail.total).toBe(1);

    const bounded = await fetchLogPage(app.url, "?min_post_first_token_ms=1500&max_post_first_token_ms=8000");
    expect(bounded.logs.map((entry) => entry.request_id)).toEqual(["pt-2"]);
    expect(bounded.total).toBe(1);
    expect(bounded.counts).toEqual({ all: 1, primary: 1, compact: 0, claude: 0 });

    const combined = await fetchLogPage(app.url, "?min_duration_ms=1000&max_first_token_ms=1001");
    expect(combined.logs.map((entry) => entry.request_id).sort()).toEqual(["pt-2", "pt-3"]);

    for (const bad of ["0", "abc", "-5", "1.5"]) {
      for (const name of ["min_post_first_token_ms", "max_post_first_token_ms"]) {
        const response = await fetch(`${app.url}/api/logs/recent?${name}=${bad}`);
        expect(response.status).toBe(400);
        await response.arrayBuffer();
      }
    }
  });

  it("filters log pages by minimum and maximum generation speed", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, upstream_host, request_id, generation_sample
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 200, 1000, "a.example", "gt-1", '{"first_output_ms":10,"duration_ms":500,"output_tokens":100}');
      insert.run(now, "claude", 502, 1000, "c.example", "gt-2", '{"first_output_ms":10,"duration_ms":1000,"output_tokens":50}');
      insert.run(now, "primary", 200, 1000, "a.example", "gt-3", '{"first_output_ms":10,"duration_ms":1000,"output_tokens":10}');
      insert.run(now, "primary", 200, 1000, "a.example", "gt-4", '{"first_output_ms":10,"duration_ms":50,"output_tokens":100}');
      insert.run(now, "primary", 200, 1000, "a.example", "gt-5", "not json");
      insert.run(now, "primary", 200, 1000, "a.example", "gt-6", null);
    } finally {
      db.close();
    }

    const fast = await fetchLogPage(app.url, "?min_generation_tps=100");
    expect(fast.logs.map((entry) => entry.request_id)).toEqual(["gt-1"]);
    expect(fast.total).toBe(1);
    expect(fast.counts).toEqual({ all: 1, primary: 1, compact: 0, claude: 0 });

    const slow = await fetchLogPage(app.url, "?max_generation_tps=100");
    expect(slow.logs.map((entry) => entry.request_id).sort()).toEqual(["gt-2", "gt-3"]);
    expect(slow.total).toBe(2);
    expect(slow.status_counts).toEqual({ all: 2, normal: 1, error: 1 });

    const bounded = await fetchLogPage(app.url, "?min_generation_tps=50&max_generation_tps=200");
    expect(bounded.logs.map((entry) => entry.request_id)).toEqual(["gt-2"]);
    expect(bounded.total).toBe(1);
    expect(bounded.host_counts.map((entry) => entry.host)).toEqual(["c.example"]);

    const errors = await fetchLogPage(app.url, "?min_generation_tps=50&status=error");
    expect(errors.logs.map((entry) => entry.request_id)).toEqual(["gt-2"]);

    for (const bad of ["0", "abc", "-5", "1.5"]) {
      for (const name of ["min_generation_tps", "max_generation_tps"]) {
        const response = await fetch(`${app.url}/api/logs/recent?${name}=${bad}`);
        expect(response.status).toBe(400);
        await response.arrayBuffer();
      }
    }
  });

  it("filters log pages by stream outcome", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, upstream_host, request_id, stream_outcome
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 200, 120, "a.example", "oc-1", "success");
      insert.run(now, "primary", 504, 5000, "a.example", "oc-2", "timeout");
      insert.run(now, "claude", 502, 800, "c.example", "oc-3", "upstream_http_error");
      insert.run(now, "primary", 200, 100, "a.example", "oc-4", null);
    } finally {
      db.close();
    }

    const timeouts = await fetchLogPage(app.url, "?outcome=timeout");
    expect(timeouts.logs.map((entry) => entry.request_id)).toEqual(["oc-2"]);
    expect(timeouts.total).toBe(1);
    expect(timeouts.counts).toEqual({ all: 1, primary: 1, compact: 0, claude: 0 });
    expect(timeouts.status_counts).toEqual({ all: 1, normal: 0, error: 1 });

    const unrecorded = await fetchLogPage(app.url, "?outcome=");
    expect(unrecorded.logs.map((entry) => entry.request_id)).toEqual(["oc-4"]);
    expect(unrecorded.total).toBe(1);

    const combined = await fetchLogPage(app.url, "?outcome=upstream_http_error&status=error");
    expect(combined.logs.map((entry) => entry.request_id)).toEqual(["oc-3"]);

    const bad = await fetch(`${app.url}/api/logs/recent?outcome=exploded`);
    expect(bad.status).toBe(400);
    await bad.arrayBuffer();
  });

  it("filters log pages by search fallback record, outcome and reason", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, web_search_recovery)
        VALUES (?, ?, 'POST', '/anthropic/v1/messages', ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "claude", 200, 100, "c.example", "sr-1", '{"reason":"unsupported","native_status":400,"providers":["mysearch"],"searches":1,"model_rounds":2,"outcome":"success"}');
      insert.run(now, "claude", 502, 100, "c.example", "sr-2", '{"reason":"native_error","native_status":502,"native_error":"boom","providers":["mysearch","tavily"],"searches":2,"model_rounds":3,"outcome":"failed"}');
      insert.run(now, "claude", 200, 100, "c.example", "sr-3", '{"reason":"always","native_status":null,"providers":["tavily"],"searches":1,"model_rounds":2,"outcome":"success"}');
      insert.run(now, "claude", 200, 100, "c.example", "sr-4", '{"reason":"remembered","native_status":null,"providers":[],"searches":0,"model_rounds":0,"outcome":"running"}');
      insert.run(now, "claude", 200, 100, "c.example", "sr-5", "not json");
      insert.run(now, "claude", 200, 100, "c.example", "sr-6", null);
    } finally {
      db.close();
    }

    const any = await fetchLogPage(app.url, "?search_recovery=any");
    expect(any.total).toBe(4);
    expect(any.logs.map((entry) => entry.request_id).sort()).toEqual(["sr-1", "sr-2", "sr-3", "sr-4"]);
    expect(any.counts).toEqual({ all: 4, primary: 0, compact: 0, claude: 4 });
    expect(any.logs.find((entry) => entry.request_id === "sr-2")?.web_search_recovery).toMatchObject({
      reason: "native_error", native_error: "boom", searches: 2, model_rounds: 3, outcome: "failed"
    });

    const success = await fetchLogPage(app.url, "?search_recovery=success");
    expect(success.logs.map((entry) => entry.request_id).sort()).toEqual(["sr-1", "sr-3"]);
    const failed = await fetchLogPage(app.url, "?search_recovery=failed");
    expect(failed.logs.map((entry) => entry.request_id)).toEqual(["sr-2"]);
    expect(failed.status_counts).toEqual({ all: 1, normal: 0, error: 1 });

    const reason = await fetchLogPage(app.url, "?search_recovery=native_error");
    expect(reason.logs.map((entry) => entry.request_id)).toEqual(["sr-2"]);
    const combined = await fetchLogPage(app.url, "?search_recovery=success&status=error");
    expect(combined.total).toBe(0);
    const successClaude = await fetchLogPage(app.url, "?search_recovery=success&route=claude");
    expect(successClaude.total).toBe(2);

    for (const bad of ["unknown", "", "any2"]) {
      const response = await fetch(`${app.url}/api/logs/recent?search_recovery=${bad}`);
      expect(response.status).toBe(400);
      await response.arrayBuffer();
    }
  });

  it("filters log pages by exact endpoint and status code", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, endpoint, status, duration_ms, upstream_host, request_id
        ) VALUES (?, ?, 'POST', ?, ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", "/v1/responses", "/responses", 200, 120, "a.example", "es-1");
      insert.run(now, "primary", "/v1/responses?trace=1", "/responses", 502, 800, "a.example", "es-2");
      insert.run(now, "claude", "/v1/messages", "/messages", 502, 900, "c.example", "es-3");
      insert.run(now, "primary", "", "responses", 200, 100, "a.example", "es-4");
      insert.run(now, "compact", "/v1/responses/compact", "/responses/compact", 200, 300, "a.example", "es-5");
    } finally {
      db.close();
    }

    const responses = await fetchLogPage(app.url, "?endpoint=%2Fv1%2Fresponses");
    expect(responses.logs.map((entry) => entry.request_id)).toEqual(["es-2", "es-1"]);
    expect(responses.total).toBe(2);
    expect(responses.counts).toEqual({ all: 2, primary: 2, compact: 0, claude: 0 });
    expect(responses.status_counts).toEqual({ all: 2, normal: 1, error: 1 });

    const legacy = await fetchLogPage(app.url, "?endpoint=responses");
    expect(legacy.logs.map((entry) => entry.request_id)).toEqual(["es-4"]);

    const failed = await fetchLogPage(app.url, "?status_code=502");
    expect(failed.logs.map((entry) => entry.request_id)).toEqual(["es-3", "es-2"]);
    expect(failed.total).toBe(2);

    const combined = await fetchLogPage(app.url, "?endpoint=%2Fv1%2Fresponses&status_code=502");
    expect(combined.logs.map((entry) => entry.request_id)).toEqual(["es-2"]);

    for (const bad of ["", "abc", "99", "600", "5.5", "-1"]) {
      const response = await fetch(`${app.url}/api/logs/recent?status_code=${bad}`);
      expect(response.status).toBe(400);
      await response.arrayBuffer();
    }
    const emptyEndpoint = await fetch(`${app.url}/api/logs/recent?endpoint=`);
    expect(emptyEndpoint.status).toBe(400);
    await emptyEndpoint.arrayBuffer();
  });

  it("filters log pages by exact trimmed error summary", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time, route, method, path, status, duration_ms, upstream_host, request_id, error_summary
        ) VALUES (?, ?, 'POST', '/v1/responses', ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      insert.run(now, "primary", 502, 800, "a.example", "er-1", "upstream down");
      insert.run(now, "primary", 502, 900, "a.example", "er-2", "  upstream down  ");
      insert.run(now, "claude", 500, 300, "c.example", "er-3", "boom");
      insert.run(now, "primary", 200, 100, "a.example", "er-4", null);
      insert.run(now, "primary", 200, 100, "a.example", "er-5", "   ");
    } finally {
      db.close();
    }

    const down = await fetchLogPage(app.url, "?error_summary=upstream%20down");
    expect(down.logs.map((entry) => entry.request_id)).toEqual(["er-2", "er-1"]);
    expect(down.total).toBe(2);
    expect(down.counts).toEqual({ all: 2, primary: 2, compact: 0, claude: 0 });
    expect(down.status_counts).toEqual({ all: 2, normal: 0, error: 2 });

    // Surrounding whitespace is trimmed before matching, like the stats bucket.
    const padded = await fetchLogPage(app.url, "?error_summary=%20upstream%20down%20");
    expect(padded.logs.map((entry) => entry.request_id)).toEqual(["er-2", "er-1"]);

    const boom = await fetchLogPage(app.url, "?error_summary=boom&status_code=500");
    expect(boom.logs.map((entry) => entry.request_id)).toEqual(["er-3"]);

    for (const bad of ["", "%20%20", "x".repeat(8193)]) {
      const response = await fetch(`${app.url}/api/logs/recent?error_summary=${bad}`);
      expect(response.status).toBe(400);
      await response.arrayBuffer();
    }
  });

  it("filters log pages by a search keyword across models and request ids", async () => {
    const primary = await startJsonUpstream({ ok: true });
    const compact = await startJsonUpstream({
      error: {
        message: "searchable-compact-model rejected",
        type: "invalid_request_error"
      }
    }, 400);
    const claude = await startClaudeJsonUpstream({
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 }
    });
    const app = await startApp(primary.url, compact.url, {
      claude: {
        base_url: claude.url,
        api_key: "saved-claude-token"
      }
    });

    await postJson(app.url, "/v1/responses", {
      model: "gpt-search-model",
      input: "searchable input"
    });
    await postJson(app.url, "/v1/responses/compact", {
      model: "searchable-compact-model",
      input: "searchable input"
    });
    await postJson(
      app.url,
      "/anthropic/v1/messages",
      {
        model: "claude-search-model",
        messages: [{ role: "user", content: "searchable input" }]
      },
      {
        "anthropic-version": "2023-06-01"
      }
    );

    const modelSearchPage = await fetchLogPage(
      app.url,
      `?${new URLSearchParams({ search: "searchable-compact-model" }).toString()}`
    );
    expect(modelSearchPage.total).toBe(1);
    expect(modelSearchPage.logs).toHaveLength(1);
    expect(modelSearchPage.logs[0]).toMatchObject({
      route: "compact",
      source_model: "searchable-compact-model"
    });
    expect(modelSearchPage.counts).toEqual({
      all: 1,
      primary: 0,
      compact: 1,
      claude: 0
    });

    const requestIdSearchPage = await fetchLogPage(
      app.url,
      `?${new URLSearchParams({ search: "searchable-compact-model" }).toString()}`
    );
    const targetRequestId = requestIdSearchPage.logs[0].request_id;
    const idSearchPage = await fetchLogPage(
      app.url,
      `?${new URLSearchParams({ search: targetRequestId.slice(0, 8) }).toString()}`
    );
    expect(idSearchPage.logs).toHaveLength(1);
    expect(idSearchPage.logs[0].request_id).toBe(targetRequestId);

    const noMatchPage = await fetchLogPage(
      app.url,
      `?${new URLSearchParams({ search: "does-not-exist-anywhere" }).toString()}`
    );
    expect(noMatchPage.logs).toHaveLength(0);
    expect(noMatchPage.total).toBe(0);
  });


  it("captures full proxied request and response bodies when enabled", async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    setEnv("COMPACTGATE_CAPTURE_DIR", captureDir);

    const primary = await startJsonUpstream({
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "PRIMARY_CAPTURE_REPLY" }]
        }
      ]
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);

    const response = await postJson(app.url, "/v1/responses", {
      model: "gpt-5.5",
      input: "capture me fully"
    });

    expect(response.status).toBe(200);
    await response.text();

    const captures = await waitForCaptureRecords(captureDir, 1);
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      route: "primary",
      source_model: "gpt-5.5",
      target_model: "gpt-5.5",
      compact_bridge_replacements: 0
    });
    expect(capturedText(captures[0].incoming_request)).toContain("capture me fully");
    expect(capturedText(captures[0].upstream_request)).toContain("capture me fully");
    expect(capturedText(captures[0].upstream_response)).toContain("PRIMARY_CAPTURE_REPLY");
    expect(captures[0].incoming_request.body.truncated).toBe(false);
    expect(captures[0].upstream_request.body.truncated).toBe(false);
    expect(captures[0].upstream_response.body.truncated).toBe(false);
  });

  it("redacts credential query values and Cookie headers in stored diagnostics", async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    setEnv("COMPACTGATE_CAPTURE_DIR", captureDir);
    const primary = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "upstream-session=response-secret"
      });
      res.end(JSON.stringify({ ok: true }));
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);

    const response = await postJson(
      app.url,
      "/v1/responses?api_key=query-secret&api-version=2026-07-16",
      { model: "gpt-5.5", input: "redact local diagnostics" },
      { cookie: "session=request-secret" }
    );
    expect(response.status).toBe(200);
    await response.text();

    const [entry] = await fetchRecentLogs(app.url);
    expect(entry.path).not.toContain("query-secret");
    expect(new URL(entry.path, app.url).searchParams.get("api_key")).toBe("[redacted]");
    expect(entry.path).toContain("api-version=2026-07-16");

    const [capture] = await waitForCaptureRecords(captureDir, 1);
    expect(JSON.stringify(capture)).not.toContain("query-secret");
    expect(capture.path).toContain("api-version=2026-07-16");
    expect(new URL(capture.upstream_url).searchParams.get("api_key")).toBe("[redacted]");
    expect(capture.incoming_request.headers.cookie).toBe("[redacted]");
    expect(capture.upstream_request.headers.cookie).toBe("[redacted]");
    expect(capture.upstream_response.headers["set-cookie"]).toBe("[redacted]");
  });

  it("bounds captured body payloads while preserving original byte lengths", async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    setEnv("COMPACTGATE_CAPTURE_DIR", captureDir);
    setEnv("COMPACTGATE_CAPTURE_BODY_MAX_BYTES", "12");

    const primary = await startJsonUpstream({
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "RESPONSE_SHOULD_BE_TRUNCATED" }]
        }
      ]
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);

    const response = await postJson(app.url, "/v1/responses", {
      model: "gpt-5.5",
      input: "REQUEST_SHOULD_BE_TRUNCATED"
    });

    expect(response.status).toBe(200);
    await response.text();

    const [capture] = await waitForCaptureRecords(captureDir, 1);
    expect(capture.incoming_request.body).toMatchObject({
      captured_byte_length: 12,
      truncated: true
    });
    expect(capture.upstream_request.body).toMatchObject({
      captured_byte_length: 12,
      truncated: true
    });
    expect(capture.upstream_response.body).toMatchObject({
      captured_byte_length: 12,
      truncated: true
    });
    expect(capture.incoming_request.body.byte_length).toBeGreaterThan(12);
    expect(capture.upstream_response.body.byte_length).toBeGreaterThan(12);
    expect(JSON.stringify(capture)).not.toContain("REQUEST_SHOULD_BE_TRUNCATED");
    expect(JSON.stringify(capture)).not.toContain("RESPONSE_SHOULD_BE_TRUNCATED");
  });

  it("ignores malformed debug capture body byte limits", async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    setEnv("COMPACTGATE_CAPTURE_DIR", captureDir);
    setEnv("COMPACTGATE_CAPTURE_BODY_MAX_BYTES", "12abc");

    const primary = await startJsonUpstream({
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "RESPONSE_SHOULD_REMAIN_VISIBLE" }]
        }
      ]
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);

    const response = await postJson(app.url, "/v1/responses", {
      model: "gpt-5.5",
      input: "REQUEST_SHOULD_REMAIN_VISIBLE"
    });

    expect(response.status).toBe(200);
    await response.text();

    const [capture] = await waitForCaptureRecords(captureDir, 1);
    expect(capture.incoming_request.body.truncated).toBe(false);
    expect(capture.upstream_request.body.truncated).toBe(false);
    expect(capture.upstream_response.body.truncated).toBe(false);
    expect(capturedText(capture.incoming_request)).toContain("REQUEST_SHOULD_REMAIN_VISIBLE");
    expect(capturedText(capture.upstream_response)).toContain("RESPONSE_SHOULD_REMAIN_VISIBLE");
  });

  it("persists all SQLite logs across restarts and pages the visible list", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-app-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));

    const primary = await startUpstream((_req, res) => res.end("{}"));
    const compact = await startJsonUpstream({ ok: true });

    const firstApp = await startAppInDir(dir, primary.url, compact.url, {
      logging: { keep_recent: 2 }
    });

    await sendCompactRequest(firstApp.url, "gpt-5.3");
    await sendCompactRequest(firstApp.url, "gpt-5.4");
    await sendCompactRequest(firstApp.url, "gpt-5.5");

    const firstLogs = await fetchRecentLogs(firstApp.url);
    expect(firstLogs).toHaveLength(2);
    expect(firstLogs.map((entry) => entry.source_model)).toEqual(["gpt-5.5", "gpt-5.4"]);
    const firstPage = await fetchLogPage(firstApp.url);
    expect(firstPage.total).toBe(3);
    expect(firstPage.latest_sequence).toBe(firstPage.logs[0].sequence);
    expect(firstPage.logs[0].sequence).toBeGreaterThan(firstPage.logs[1].sequence!);
    const filteredPage = await fetchLogPage(firstApp.url, "?route=primary");
    expect(filteredPage.logs).toHaveLength(0);
    expect(filteredPage.latest_sequence).toBe(firstPage.latest_sequence);
    expect(firstPage.all_total).toBe(3);
    expect(firstPage.provider_counts).toEqual({
      all: 3,
      openai: 3,
      claude: 0
    });
    expect(firstPage.has_more).toBe(true);

    const oversizedPage = await fetchLogPage(firstApp.url, "?limit=999");
    expect(oversizedPage.limit).toBe(2);
    expect(oversizedPage.logs).toHaveLength(2);
    expect(oversizedPage.logs.map((entry) => entry.source_model)).toEqual(["gpt-5.5", "gpt-5.4"]);
    expect(oversizedPage.total).toBe(3);
    expect(oversizedPage.has_more).toBe(true);

    const unsafeOffsetPage = await fetchLogPage(firstApp.url, "?limit=1&offset=999999999999999999999999999999");
    expect(unsafeOffsetPage.offset).toBe(0);
    expect(unsafeOffsetPage.logs).toHaveLength(1);
    expect(unsafeOffsetPage.logs[0].source_model).toBe("gpt-5.5");
    expect(unsafeOffsetPage.total).toBe(3);
    expect(unsafeOffsetPage.has_more).toBe(true);

    const malformedNumericPage = await fetchLogPage(firstApp.url, "?limit=1abc&offset=2abc");
    expect(malformedNumericPage.limit).toBe(2);
    expect(malformedNumericPage.offset).toBe(0);
    expect(malformedNumericPage.logs.map((entry) => entry.source_model)).toEqual(["gpt-5.5", "gpt-5.4"]);

    await firstApp.close();

    const restartedApp = await startAppInDir(dir, primary.url, compact.url, {
      logging: { keep_recent: 2 }
    });
    const restartedLogs = await fetchRecentLogs(restartedApp.url);

    expect(restartedLogs).toHaveLength(2);
    expect(restartedLogs.map((entry) => entry.source_model)).toEqual(["gpt-5.5", "gpt-5.4"]);
    const olderPage = await fetchLogPage(restartedApp.url, "?limit=2&offset=2");
    expect(olderPage.logs).toHaveLength(1);
    expect(olderPage.logs[0].source_model).toBe("gpt-5.3");
    expect(olderPage.total).toBe(3);
    expect(olderPage.has_more).toBe(false);
    expect(olderPage.latest_sequence).toBe(firstPage.latest_sequence);
    expect(olderPage.logs[0].sequence).toBeLessThan(firstPage.logs[1].sequence!);
    expect(JSON.stringify(restartedLogs)).not.toContain("sensitive prompt");
  });

  it("ignores COMPACTGATE_LOG_DB and always writes the config-derived log database", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-app-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const overrideDbPath = path.join(dir, "runtime", "override-logs.sqlite");
    process.env.COMPACTGATE_LOG_DB = overrideDbPath;
    cleanupEnvKeys.add("COMPACTGATE_LOG_DB");

    const primary = await startUpstream((_req, res) => res.end("{}"));
    const compact = await startJsonUpstream({ ok: true });
    const app = await startAppInDir(dir, primary.url, compact.url);

    await sendCompactRequest(app.url, "gpt-5.6");

    const page = await fetchLogPage(app.url);
    expect(page.provider_counts).toEqual({
      all: 1,
      openai: 1,
      claude: 0
    });
    expect(page.logs[0].source_model).toBe("gpt-5.6");
    expect("storage" in page).toBe(false);

    const defaultDbCount = readLogCount(path.join(dir, "compactgate-logs.sqlite"));
    expect(defaultDbCount).toBe(1);
    expect(() => readLogCount(overrideDbPath)).toThrow();
  });

  it("migrates older SQLite log databases with usage metric defaults", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-app-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    seedLegacyLogDatabase(path.join(dir, "compactgate-logs.sqlite"));

    const app = await startAppInDir(dir);
    const [entry] = await fetchRecentLogs(app.url);

    expect(entry).toMatchObject({
      route: "compact",
      path: "/v1/responses/compact",
      endpoint: "/v1/responses/compact",
      request_type: "http",
      incoming_request_body: null,
      upstream_request_body: null,
      upstream_response_body: null,
      input_tokens: null,
      output_tokens: null,
      cached_input_tokens: null,
      cached_output_tokens: null,
      reasoning_tokens: null,
      additive_cached_input_tokens: false,
      additive_cached_output_tokens: false,
      total_tokens: null
    });
  });
});

/**
 * Captures store base64 only, so read them back the way the API does. Decoding
 * here also proves the stored bytes still round-trip.
 */
function capturedText(
  payload: { body: CaptureSerializedBody; headers: Record<string, string | string[] | undefined> }
): string {
  return decodeCaptureBody(payload.body, payload.headers).text ?? "";
}
