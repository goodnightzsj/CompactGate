import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { StudioEventBroadcaster } from "../src/server/studio-events.js";
import type {
  HealthResponse,
  PublicConfig,
  RequestLogEntry,
  StudioSnapshotEvent
} from "../src/shared/types.js";
import {
  captureBody,
  cleanup,
  fetchRecentLogs,
  openSseStream,
  startApp,
  startAppInDir,
  startUpstream,
  waitForCaptureRecords
} from "./helpers/server-test-utils.js";

describe("CompactGate HTTP basics", () => {
  it("returns health status", async () => {
    const app = await startApp();

    const response = await fetch(`${app.url}/api/health`);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.logger).toMatchObject({
      persist_error_count: 0,
      last_persist_error: null,
      last_persist_error_at: null
    });
    expect(body.logger.database_path).toContain("compactgate-logs.sqlite");
  });

  it("keeps the bound endpoint in HTTP and live snapshots when the next startup address changes", async () => {
    const app = await startApp();
    const listen = new URL(app.url).host;
    const nextListen = "127.0.0.1:1234";
    const sse = await openSseStream(`${app.url}/api/events`);
    expect(await sse.waitForEvent("snapshot")).toMatchObject({ health: { listen } });
    const saved = await fetch(`${app.url}/api/config`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ listen: nextListen })
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ listen: nextListen });
    expect(await sse.waitForEvent("snapshot")).toMatchObject({ config: { listen: nextListen }, health: { listen } });
    expect(await (await fetch(`${app.url}/api/health`)).json()).toMatchObject({ listen });
    await sse.close();
  });

  it("returns 426 for Responses WebSocket upgrades so Codex falls back to HTTP", async () => {
    const app = await startApp();
    const target = new URL(app.url);
    const response = await sendRawHttpRequest(
      app.url,
      [
        "GET /v1/responses HTTP/1.1",
        `Host: ${target.host}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGVzdC1jb21wYWN0Z2F0ZQ==",
        "",
        ""
      ].join("\r\n")
    );

    expect(response).toMatchObject({ status: 426, text: "" });
  });

  it("retrieves logs by request ID and preserves duplicate-ID conflicts", async () => {
    const primary = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const app = await startApp(primary.url, primary.url);

    const proxyResponse = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "lookup me" })
    });
    expect(proxyResponse.status).toBe(200);
    await proxyResponse.text();
    const requestId = proxyResponse.headers.get("x-compactgate-request-id");
    expect(requestId).toEqual(expect.any(String));

    const foundResponse = await fetch(`${app.url}/api/logs/${requestId}`);
    expect(foundResponse.status).toBe(200);
    expect(await foundResponse.json()).toMatchObject({
      request_id: requestId,
      capture_status: "none"
    });

    const missingResponse = await fetch(`${app.url}/api/logs/missing-request-id`);
    expect(missingResponse.status).toBe(404);

    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time,
          route,
          method,
          path,
          status,
          duration_ms,
          upstream_host,
          request_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let index = 0; index < 2; index += 1) {
        insert.run(
          new Date(Date.UTC(2026, 6, 15, 0, 0, index)).toISOString(),
          "primary",
          "POST",
          "/v1/responses",
          200,
          1,
          "legacy.example",
          "duplicate-api-request-id"
        );
      }
    } finally {
      db.close();
    }

    const duplicateResponse = await fetch(
      `${app.url}/api/logs/duplicate-api-request-id`
    );
    expect(duplicateResponse.status).toBe(409);
    expect(await duplicateResponse.json()).toMatchObject({
      request_id: "duplicate-api-request-id"
    });
  });

  it("serves persisted SQLite bodies on demand and reports purge and missing states", async () => {
    const primary = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const app = await startApp(primary.url, primary.url, { logging: { persist_body: true } });

    const proxyResponse = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "stored body marker" })
    });
    expect(proxyResponse.status).toBe(200);
    await proxyResponse.text();
    const requestId = proxyResponse.headers.get("x-compactgate-request-id");
    expect(requestId).toEqual(expect.any(String));

    // Metadata responses still omit bodies; only the explicit body route returns them.
    const metadataResponse = await fetch(`${app.url}/api/logs/${requestId}`);
    expect(metadataResponse.status).toBe(200);
    expect(await metadataResponse.json()).toMatchObject({
      request_id: requestId,
      body_status: "present",
      incoming_request_body: null
    });

    const bodyResponse = await fetch(`${app.url}/api/logs/${requestId}/body`);
    expect(bodyResponse.status).toBe(200);
    expect(bodyResponse.headers.get("cache-control")).toBe("no-store");
    expect(await bodyResponse.json()).toMatchObject({
      request_id: requestId,
      body_status: "present",
      incoming_request_body: expect.stringContaining("stored body marker"),
      upstream_request_body: expect.stringContaining("stored body marker"),
      upstream_response_body: expect.stringContaining("ok"),
      client_response_body: null
    });

    expect((await fetch(`${app.url}/api/logs/missing-request-id/body`)).status).toBe(404);

    const purgeResponse = await fetch(`${app.url}/api/logs/maintenance/purge-bodies`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true })
    });
    expect(purgeResponse.status).toBe(200);
    const purgedResponse = await fetch(`${app.url}/api/logs/${requestId}/body`);
    expect(purgedResponse.status).toBe(410);
    expect(await purgedResponse.json()).toMatchObject({
      request_id: requestId,
      body_status: "purged"
    });
  });

  it("serves managed captures without exposing filesystem paths", async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-api-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    const primary = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const app = await startApp(primary.url, primary.url, {
      logging: {
        capture_dir: captureDir
      }
    });

    const proxyResponse = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "capture api" })
    });
    expect(proxyResponse.status).toBe(200);
    await proxyResponse.text();
    const requestId = proxyResponse.headers.get("x-compactgate-request-id");
    expect(requestId).toEqual(expect.any(String));
    await waitForCaptureRecords(captureDir, 1);

    const metadataResponse = await fetch(`${app.url}/api/logs/${requestId}`);
    expect(metadataResponse.status).toBe(200);
    expect(await metadataResponse.json()).toMatchObject({
      request_id: requestId,
      capture_path: null,
      capture_status: "present"
    });

    const viewResponse = await fetch(`${app.url}/api/logs/${requestId}/capture`);
    expect(viewResponse.status).toBe(200);
    expect(await viewResponse.json()).toMatchObject({
      request_id: requestId,
      incoming_request: {
        body: {
          text: expect.stringContaining("capture api")
        }
      }
    });

    const downloadResponse = await fetch(
      `${app.url}/api/logs/${requestId}/capture/download`
    );
    expect(downloadResponse.status).toBe(200);
    expect(downloadResponse.headers.get("content-disposition")).toContain(
      `compactgate-capture-${requestId}.json`
    );
    expect(await downloadResponse.json()).toMatchObject({
      request_id: requestId
    });
  });

  it("returns deterministic capture lifecycle statuses and converges missing files to purged", async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-api-"));
    cleanup.push(() => rm(captureDir, { recursive: true, force: true }));
    const app = await startApp(undefined, undefined, {
      logging: {
        capture_dir: captureDir
      }
    });
    const databasePath = path.join(app.dir, "compactgate-logs.sqlite");
    const db = new DatabaseSync(databasePath);

    try {
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time,
          route,
          method,
          path,
          status,
          duration_ms,
          upstream_host,
          request_id,
          capture_path,
          capture_status
        ) VALUES (?, 'primary', 'POST', '/v1/responses', 200, 1, 'test.example', ?, ?, ?)
      `);
      insert.run(new Date().toISOString(), "capture-none", null, "none");
      insert.run(new Date().toISOString(), "capture-pending", null, "pending");
      insert.run(new Date().toISOString(), "capture-purged", null, "purged");
      const missingPath = path.join(
        captureDir,
        "compactgate-capture-0001-primary-v1-responses-00000000-0000-0000-0000-000000000004.json"
      );
      insert.run(new Date().toISOString(), "capture-missing", missingPath, "present");
      insert.run(new Date().toISOString(), "capture-duplicate", null, "none");
      insert.run(new Date().toISOString(), "capture-duplicate", null, "none");
    } finally {
      db.close();
    }

    const sse = await openSseStream(`${app.url}/api/events`);
    await sse.waitForEvent("snapshot");

    expect((await fetch(`${app.url}/api/logs/unknown/capture`)).status).toBe(404);
    expect((await fetch(`${app.url}/api/logs/capture-none/capture`)).status).toBe(404);
    expect((await fetch(`${app.url}/api/logs/capture-pending/capture`)).status).toBe(202);
    expect((await fetch(`${app.url}/api/logs/capture-purged/capture`)).status).toBe(410);
    expect((await fetch(`${app.url}/api/logs/capture-duplicate/capture`)).status).toBe(409);
    expect((await fetch(`${app.url}/api/logs/capture-missing/capture`)).status).toBe(410);

    const convergedResponse = await fetch(`${app.url}/api/logs/capture-missing`);
    expect(convergedResponse.status).toBe(200);
    expect(await convergedResponse.json()).toMatchObject({
      capture_path: null,
      capture_status: "purged"
    });
    expect(await sse.waitForEvent("log")).toMatchObject({
      operation: "update",
      entry: {
        request_id: "capture-missing",
        capture_path: null,
        capture_status: "purged"
      }
    });
    await sse.close();
  });

  it("requires confirmation before purging SQLite bodies and preserves metadata rows", async () => {
    const app = await startApp();
    const databasePath = path.join(app.dir, "compactgate-logs.sqlite");
    const db = new DatabaseSync(databasePath);

    try {
      db.prepare(`
        INSERT INTO request_logs (
          time,
          route,
          method,
          path,
          incoming_request_body,
          body_status,
          status,
          duration_ms,
          upstream_host,
          request_id
        ) VALUES (?, 'primary', 'POST', '/v1/responses', 'stored body', 'present', 200, 1, 'test.example', 'purge-body-api')
      `).run(new Date().toISOString());
    } finally {
      db.close();
    }

    const sse = await openSseStream(`${app.url}/api/events`);
    const initialSnapshot = await sse.waitForEvent("snapshot") as StudioSnapshotEvent;
    expect(initialSnapshot.log_page.logs.find((entry) => entry.request_id === "purge-body-api"))
      .toMatchObject({ body_status: "present" });

    const rejectedResponse = await fetch(`${app.url}/api/logs/maintenance/purge-bodies`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: false })
    });
    expect(rejectedResponse.status).toBe(400);

    const purgeResponse = await fetch(`${app.url}/api/logs/maintenance/purge-bodies`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true })
    });
    expect(purgeResponse.status).toBe(200);
    expect(await purgeResponse.json()).toMatchObject({
      rows_cleared: 1,
      row_count_before: 1,
      row_count_after: 1
    });
    const purgedSnapshot = await sse.waitForEvent("snapshot") as StudioSnapshotEvent;
    expect(purgedSnapshot.log_page.logs.find((entry) => entry.request_id === "purge-body-api"))
      .toMatchObject({ body_status: "purged" });

    const metadataResponse = await fetch(`${app.url}/api/logs/purge-body-api`);
    expect(metadataResponse.status).toBe(200);
    expect(await metadataResponse.json()).toMatchObject({
      body_status: "purged"
    });
    await sse.close();
  });

  it("invalidates logs and reports partial completion when incremental reclamation fails", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      db.prepare(`INSERT INTO request_logs (time, route, method, path, incoming_request_body,
        body_status, status, duration_ms, upstream_host, request_id)
        VALUES (?, 'primary', 'POST', '/v1/responses', ?, 'present', 200, 1,
        'synthetic.invalid', 'partial-purge')`).run(new Date().toISOString(), "x".repeat(32 * 1024));
    } finally { db.close(); }
    const sse = await openSseStream(`${app.url}/api/events`);
    await sse.waitForEvent("snapshot");
    const originalExec = DatabaseSync.prototype.exec;
    const reclaim = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.startsWith("PRAGMA incremental_vacuum(")) throw new Error("Synthetic reclamation failure");
      return originalExec.call(this, sql);
    });
    try {
      const response = await fetch(`${app.url}/api/logs/maintenance/purge-bodies`, {
        method: "POST", headers: { "content-type": "application/json" }, body: '{"confirm":true}'
      });
      expect(response.status).toBe(500);
      expect((await response.json()).error).toMatch(/Cleared bodies from 1 log rows.*Synthetic reclamation failure/);
      const snapshot = await sse.waitForEvent("snapshot") as StudioSnapshotEvent;
      expect(snapshot.logs_invalidated).toBe(true);
      expect(snapshot.log_page.logs[0]?.body_status).toBe("purged");
    } finally { reclaim.mockRestore(); await sse.close(); }
  });

  it("serves static assets without falling back missing files to the SPA index", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-static-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "dist/public/assets"), { recursive: true });
    await writeFile(
      path.join(dir, "dist/public/index.html"),
      '<!doctype html><script type="module" src="/assets/app.js"></script><div id="root"></div>'
    );
    await writeFile(path.join(dir, "dist/public/assets/app.js"), "console.log('ok');");

    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      const app = await startAppInDir(dir);

      const indexResponse = await fetch(`${app.url}/`);
      expect(indexResponse.status).toBe(200);
      expect(indexResponse.headers.get("cache-control")).toBe("no-cache");
      expect(await indexResponse.text()).toContain("/assets/app.js");

      const assetResponse = await fetch(`${app.url}/assets/app.js`);
      expect(assetResponse.status).toBe(200);
      expect(assetResponse.headers.get("cache-control")).toBe(
        "no-cache"
      );
      expect(await assetResponse.text()).toBe("console.log('ok');");

      const missingAssetResponse = await fetch(`${app.url}/assets/missing.js`);
      expect(missingAssetResponse.status).toBe(404);
      expect(await missingAssetResponse.json()).toEqual({ error: "File not found." });

      const missingExtensionlessAssetResponse = await fetch(`${app.url}/assets/missing`);
      expect(missingExtensionlessAssetResponse.status).toBe(404);
      expect(await missingExtensionlessAssetResponse.json()).toEqual({ error: "File not found." });

      const routeResponse = await fetch(`${app.url}/config/profiles`);
      expect(routeResponse.status).toBe(200);
      expect(routeResponse.headers.get("cache-control")).toBe("no-cache");
      expect(await routeResponse.text()).toContain("/assets/app.js");
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("returns a controlled client error for malformed static URL encoding", async () => {
    const app = await startApp();

    const response = await fetch(`${app.url}/%E0%A4%A`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Malformed URL path." });
  });

  it("returns a controlled client error for malformed absolute request targets", async () => {
    const app = await startApp();

    const result = await sendRawHttpRequest(app.url, [
      "GET http://% HTTP/1.1",
      "Host: compactgate.local",
      "Connection: close",
      "",
      ""
    ].join("\r\n"));

    expect(result).toMatchObject({ status: 400 });
    if ("status" in result) {
      expect(JSON.parse(result.text)).toEqual({ error: "Malformed request URL." });
    }
  });

  it("streams snapshot and pushed log events over SSE", async () => {
    const primary = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);
    const sse = await openSseStream(`${app.url}/api/events`);

    const snapshot = (await sse.waitForEvent("snapshot")) as {
      logs: RequestLogEntry[];
      health: HealthResponse;
      config: PublicConfig;
    };
    expect(snapshot.logs).toEqual([]);
    expect(snapshot.health.status).toBe("ok");
    expect(snapshot.config.listen).toContain("127.0.0.1");

    const response = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5", input: "stream me" }),
      headers: { "content-type": "application/json" }
    });
    expect(response.status).toBe(200);
    await response.text();

    const logEvent = (await sse.waitForEvent("log")) as {
      entry: RequestLogEntry;
    };
    expect(logEvent.entry).toMatchObject({
      route: "primary",
      source_model: "gpt-5.5",
      target_model: "gpt-5.5",
      status: 200,
      incoming_request_body: null,
      upstream_request_body: null,
      upstream_response_body: null
    });
    expect(JSON.stringify(logEvent)).not.toContain("stream me");

    await sse.close();
  });

  it("rejects SSE subscriptions above the configured admission limit", () => {
    const broadcaster = new StudioEventBroadcaster({ maxClients: 1 });
    const snapshot = {
      config: { listen: "127.0.0.1:0" },
      health: { status: "ok" },
      logs: [],
      log_page: { logs: [], limit: 1, offset: 0, total: 0, all_total: 0, has_more: false }
    };
    const firstReq = new FakeRequest();
    const firstRes = new FakeResponse();
    const secondReq = new FakeRequest();
    const secondRes = new FakeResponse();

    broadcaster.subscribe(
      firstReq as unknown as IncomingMessage,
      firstRes as unknown as ServerResponse,
      snapshot as never
    );
    broadcaster.subscribe(
      secondReq as unknown as IncomingMessage,
      secondRes as unknown as ServerResponse,
      snapshot as never
    );

    expect(firstRes.statusCode).toBe(200);
    expect(firstRes.body).toContain("event: snapshot");
    expect(firstRes.writableEnded).toBe(false);
    expect(secondRes.statusCode).toBe(429);
    expect(secondRes.body).toContain("Too many live event clients.");
    expect(secondRes.writableEnded).toBe(true);

    broadcaster.close();
    expect(firstRes.writableEnded).toBe(true);
  });

  it("keeps SSE clients when event writes report backpressure", () => {
    const broadcaster = new StudioEventBroadcaster({ maxClients: 1 });
    const snapshot = {
      config: { listen: "127.0.0.1:0" },
      health: { status: "ok" },
      logs: [],
      log_page: { logs: [], limit: 1, offset: 0, total: 0, all_total: 0, has_more: false }
    };
    const req = new FakeRequest();
    const res = new FakeResponse({ backpressureAfter: 2 });

    broadcaster.subscribe(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      snapshot as never
    );

    expect(res.statusCode).toBe(200);
    expect(res.writableEnded).toBe(false);
    expect(res.body).toContain("event: snapshot");
    const writesAfterSubscribe = res.writeCount;

    broadcaster.broadcastLog({
      time: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      route: "primary",
      method: "POST",
      path: "/v1/responses",
      endpoint: "/v1/responses",
      request_type: "http",
      reasoning_effort: null,
      request_summary: null,
      incoming_request_body: "large incoming body",
      upstream_request_body: "large upstream body",
      upstream_response_body: "large response body",
      client_response_body: null,
      body_status: "present",
      compact_response_normalized: false,
      compact_response_normalize_reason: null,
      compact_response_synthetic_source: null,
      source_model: "gpt-5.5",
      target_model: "gpt-5.5",
      response_model: null,
      status: 200,
      duration_ms: 1,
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
      upstream_host: "upstream.test",
      user_agent: null,
      key_name: null,
      request_id: "req-1",
      error_summary: null,
      capture_path: null,
      capture_status: "none"
    });

    expect(res.writeCount).toBeGreaterThan(writesAfterSubscribe);
    expect(res.body).toContain("event: log");
    expect(res.body).not.toContain("large incoming body");
    expect(res.body).not.toContain("large upstream body");
    expect(res.body).not.toContain("large response body");
    broadcaster.close();
    expect(res.writableEnded).toBe(true);
  });

  it("drops SSE clients when event writes throw", () => {
    const broadcaster = new StudioEventBroadcaster({ maxClients: 1 });
    const snapshot = {
      config: { listen: "127.0.0.1:0" },
      health: { status: "ok" },
      logs: [],
      log_page: { logs: [], limit: 1, offset: 0, total: 0, all_total: 0, has_more: false }
    };
    const req = new FakeRequest();
    const res = new FakeResponse({ throwWritesAfter: 2 });

    broadcaster.subscribe(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      snapshot as never
    );

    expect(res.statusCode).toBe(200);
    // Each event is one write now, so the snapshot's single write succeeds and the
    // throwing write is the one the next broadcast makes.
    expect(res.body).toContain("event: snapshot");
    expect(res.writableEnded).toBe(false);

    broadcaster.broadcastLog({
      time: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      route: "primary",
      method: "POST",
      path: "/v1/responses",
      endpoint: "/v1/responses",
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
      source_model: "gpt-5.5",
      target_model: "gpt-5.5",
      response_model: null,
      status: 200,
      duration_ms: 1,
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
      upstream_host: "upstream.test",
      user_agent: null,
      key_name: null,
      request_id: "req-1",
      error_summary: null,
      capture_path: null,
      capture_status: "none"
    });

    expect(res.writeCount).toBe(2);
    expect(res.writableEnded).toBe(true);
    broadcaster.close();
  });

  it("streams primary responses without buffering the upstream body", async () => {
    const primary = await startUpstream((req, res) => {
      captureBody(req).then(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        setTimeout(() => {
          res.end("data: second\n\n");
        }, 5);
      });
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);

    const response = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.5" }),
      headers: { "content-type": "application/json" }
    });

    expect(response.headers.get("x-compactgate-route")).toBe("primary");
    expect(await response.text()).toBe("data: first\n\ndata: second\n\n");

    const logsResponse = await fetch(`${app.url}/api/logs/recent`);
    const logsBody = await logsResponse.json();
    expect(logsBody.logs[0]).toMatchObject({
      route: "primary",
      source_model: "gpt-5.5",
      target_model: "gpt-5.5"
    });
  });

  it("rewrites primary request model overrides before forwarding upstream", async () => {
    const upstreamBodies: string[] = [];
    const primary = await startUpstream(async (req, res) => {
      upstreamBodies.push(await captureBody(req));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url, {
      primary: {
        model_override: "gpt-5.5"
      }
    });

    const response = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.4", input: "rewrite me" }),
      headers: { "content-type": "application/json" }
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(upstreamBodies[0])).toMatchObject({
      model: "gpt-5.5",
      input: "rewrite me"
    });

    const logs = await fetchRecentLogs(app.url);
    expect(logs[0]).toMatchObject({
      route: "primary",
      source_model: "gpt-5.4",
      target_model: "gpt-5.5"
    });
  });

  it("does not inject a primary model override into no-model request bodies", async () => {
    const upstreamBodies: string[] = [];
    const primary = await startUpstream(async (req, res) => {
      upstreamBodies.push(await captureBody(req));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url, {
      primary: {
        model_override: "gpt-5.5"
      }
    });

    const response = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ input: "no model here" }),
      headers: { "content-type": "application/json" }
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(upstreamBodies[0])).toEqual({ input: "no model here" });

    const logs = await fetchRecentLogs(app.url);
    expect(logs[0]).toMatchObject({
      route: "primary",
      source_model: null,
      target_model: null
    });
  });

  it("passes through bodyless primary requests when a model override is configured", async () => {
    const upstreamRequests: Array<{ method: string | undefined; url: string | undefined; body: string }> = [];
    const primary = await startUpstream(async (req, res) => {
      upstreamRequests.push({
        method: req.method,
        url: req.url,
        body: await captureBody(req)
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url, {
      primary: {
        model_override: "gpt-5.5"
      }
    });

    const response = await fetch(`${app.url}/v1/models`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [] });
    expect(upstreamRequests[0]).toEqual({
      method: "GET",
      url: "/v1/models",
      body: ""
    });
  });

  it.each(["primary", "primary-chunked", "remote-v1", "local", "remote-v2", "chat"] as const)(
    "forwards %s request bodies larger than 10 MiB without truncation",
    async (mode) => {
      const upstreamBodies: string[] = [];
      const upstream = await startUpstream(async (req, res) => {
        upstreamBodies.push(await captureBody(req));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ output: [] }));
      });
      const app = await startApp(upstream.url, upstream.url, {
        primary: { upstream_protocol: mode === "chat" ? "openai_chat" : "openai_responses" },
        compact: { model_mode: "custom", model_override: "gpt-5.5" }
      });
      const content = "a".repeat(11 * 1024 * 1024) + "完整尾部";
      const payload = mode === "chat"
        ? { model: "gpt-5.5", messages: [{ role: "user", content }] }
        : {
            model: "gpt-5.5",
            input: [
              { role: "user", content },
              ...(mode === "remote-v2" ? [{ type: "compaction_trigger" }] : [])
            ],
            ...(mode === "local" ? {
              client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) }
            } : {})
          };
      const pathname = mode === "remote-v1" ? "/v1/responses/compact"
        : mode === "chat" ? "/v1/chat/completions" : "/v1/responses";
      const result = await postRawBody(
        `${app.url}${pathname}`, Buffer.from(JSON.stringify(payload)), mode === "primary-chunked"
      );

      expect(result).toMatchObject({ status: 200 });
      expect(upstreamBodies).toHaveLength(1);
      expect(JSON.parse(upstreamBodies[0])).toEqual(payload);
    }
  );

  it("accepts management JSON bodies larger than 10 MiB without changing validation", async () => {
    const app = await startApp();
    const padding = "a".repeat(11 * 1024 * 1024);
    const body = Buffer.from(JSON.stringify({
      path: "/v1/responses", body: { model: "gpt-5.5", input: padding }
    }));

    const result = await postRawBody(`${app.url}/api/test-route`, body);

    expect(result).toMatchObject({ status: 200 });
    if ("text" in result) {
      expect(JSON.parse(result.text)).toMatchObject({ route: "primary", source_model: "gpt-5.5" });
    }
    const invalid = await postRawBody(`${app.url}/api/test-route`, body.subarray(0, body.byteLength - 1));
    expect(invalid).toMatchObject({ status: 400 });
  });

  it("settles OpenAI request body reads when the client disconnects mid-upload", async () => {
    const primary = await startUpstream(async (req, res) => {
      await captureBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);

    await postPartialBodyAndAbort(
      `${app.url}/v1/responses`,
      Buffer.from('{"model":"gpt-5.5","input":"partial')
    );

    const log = await waitForLatestLog(app.url, (entry) =>
      entry.route === "primary" &&
      entry.status === 502 &&
      entry.error_summary === "Client disconnected before request body completed."
    );

    expect(log).toMatchObject({
      route: "primary",
      endpoint: "/v1/responses",
      status: 502,
      error_summary: "Client disconnected before request body completed."
    });
  });
});

function postRawBody(
  targetUrl: string,
  body: Buffer,
  chunked = false
): Promise<{ status: number | undefined; text: string } | { error: string }> {
  const target = new URL(targetUrl);
  return new Promise((resolve) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(chunked ? {} : { "content-length": String(body.byteLength) })
        }
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode,
            text: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      resolve({ error: error.code ?? error.message });
    });
    if (chunked) {
      request.write(body.subarray(0, body.byteLength / 2));
      request.end(body.subarray(body.byteLength / 2));
    } else {
      request.end(body);
    }
  });
}

function sendRawHttpRequest(
  targetUrl: string,
  requestText: string
): Promise<{ status: number; text: string } | { error: string; text?: string }> {
  const target = new URL(targetUrl);
  return new Promise((resolve) => {
    let settled = false;
    let responseText = "";
    const socket = net.connect(Number(target.port), target.hostname);

    const settle = (result: { status: number; text: string } | { error: string; text?: string }) => {
      if (settled) {
        return;
      }

      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(750, () => {
      settle({ error: "timeout", text: responseText });
    });
    socket.on("connect", () => {
      socket.write(requestText);
    });
    socket.on("data", (chunk: Buffer) => {
      responseText += chunk.toString("utf8");
    });
    socket.on("end", () => {
      settle(parseRawHttpResponse(responseText));
    });
    socket.on("close", () => {
      settle(responseText ? parseRawHttpResponse(responseText) : { error: "closed" });
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      settle({ error: error.code ?? error.message, text: responseText });
    });
  });
}

function parseRawHttpResponse(text: string): { status: number; text: string } | { error: string; text: string } {
  const match = /^HTTP\/1\.\d\s+(\d+)/.exec(text);
  if (!match) {
    return { error: "invalid-response", text };
  }

  return {
    status: Number(match[1]),
    text: text.split("\r\n\r\n").slice(1).join("\r\n\r\n")
  };
}

function postPartialBodyAndAbort(targetUrl: string, bodyPrefix: Buffer): Promise<void> {
  const target = new URL(targetUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(bodyPrefix.byteLength + 4096)
        }
      }
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNRESET" || error.code === "EPIPE") {
        resolve();
        return;
      }

      reject(error);
    });
    request.write(bodyPrefix, () => {
      request.destroy();
      resolve();
    });
  });
}

async function waitForLatestLog(
  appUrl: string,
  predicate: (entry: RequestLogEntry) => boolean
): Promise<RequestLogEntry> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const logs = await fetchRecentLogs(appUrl);
    const entry = logs.find(predicate);
    if (entry) {
      return entry;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error("Timed out waiting for matching request log.");
}

class FakeRequest extends EventEmitter {}

class FakeResponse extends EventEmitter {
  body = "";
  destroyed = false;
  headers: Record<string, string | number | readonly string[]> = {};
  statusCode = 0;
  writableEnded = false;
  writeCount = 0;

  constructor(private readonly options: { backpressureAfter?: number; throwWritesAfter?: number } = {}) {
    super();
  }

  writeHead(statusCode: number, headers?: Record<string, string | number | readonly string[]>): this {
    this.statusCode = statusCode;
    this.headers = headers ?? {};
    return this;
  }

  flushHeaders(): void {
    // The real ServerResponse flushes headers for SSE; fake responses only record writes.
  }

  write(chunk: string): boolean {
    this.writeCount += 1;
    if (this.options.throwWritesAfter !== undefined && this.writeCount >= this.options.throwWritesAfter) {
      throw new Error("Simulated write failure.");
    }
    this.body += chunk;
    return this.options.backpressureAfter === undefined || this.writeCount < this.options.backpressureAfter;
  }

  end(chunk?: string): this {
    if (chunk) {
      this.body += chunk;
    }
    this.writableEnded = true;
    this.emit("close");
    return this;
  }
}
