import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_LOG_DATABASE_BYTES,
  RequestLogger
} from "../src/server/logger.js";
import { LOG_EFFECTIVE_MODEL_SQL } from "../src/server/logger-helpers.js";
import { addLog, emptyUsageMetrics } from "../src/server/proxy-support.js";
import { providerStateBindingIdentityHashes } from "../src/server/provider-state-binding.js";
import { providerStateTargetHealthKey } from "../src/server/provider-state-evidence.js";
import type { RequestLogEntry } from "../src/shared/types.js";
import { ALL_HOSTS_FILTER, emptyLogPage, mergeLiveLogPage } from "../src/ui/logs/log-utils.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const clean = cleanup.pop();
    if (clean) {
      await clean();
    }
  }
});

describe("RequestLogger", () => {
  it("purges capture references even when their usage contains an out-of-range integer", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-overflow-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));
    const capture = path.join(dir, "synthetic.json");
    try {
      logger.add({ ...logEntry(0), capture_path: capture, capture_status: "present", total_tokens: Number.MAX_SAFE_INTEGER + 1 });
      expect(logger.markCapturePurged(capture)).toMatchObject([{ total_tokens: null, capture_status: "purged", capture_path: null }]);
      expect(logger.getByRequestId("request-0")).toMatchObject({ status: "found", entry: { total_tokens: null, capture_status: "purged" } });
      expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
    } finally { await logger.close(); }
  });

  it("migrates nullable generation samples without backfilling old timing or changing billing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-generation-log-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const database = path.join(dir, "logs.sqlite");
    let logger = new RequestLogger(20, database);
    const entry = logEntry(0);
    logger.add(entry);
    logger.close();
    // Reopen the same synthetic database with the column absent, as on upgrade.
    const legacy = new DatabaseSync(database);
    legacy.exec("ALTER TABLE request_logs DROP COLUMN generation_sample");
    legacy.close();
    logger = new RequestLogger(20, database);
    const generation_sample = { first_output_ms: 1200.5, duration_ms: 1000.25, output_tokens: 800 };
    try {
      expect(logger.recent()[0]).toMatchObject({ first_token_ms: entry.first_token_ms, generation_sample: null });
      logger.add({ ...logEntry(1), generation_sample });
      expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
      expect(logger.recent()[0]).toMatchObject({ generation_sample, output_tokens: logEntry(1).output_tokens });
      expect(logger.page({ limit: 20, offset: 0 }).logs[0].generation_sample).toEqual(generation_sample);
      expect(logger.getByRequestId(logEntry(1).request_id)).toMatchObject({ status: "found", entry: { generation_sample } });
    } finally { logger.close(); }
    logger = new RequestLogger(20, database);
    try { expect(logger.recent()[0].generation_sample).toEqual(generation_sample); }
    finally { logger.close(); }
  });

  it("migrates result_category and filters legacy rows separately", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-result-category-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const database = path.join(dir, "logs.sqlite");
    let logger = new RequestLogger(20, database);
    logger.add(logEntry(0));
    logger.close();
    // Reopen with the column absent, as when upgrading an older database.
    const legacy = new DatabaseSync(database);
    legacy.exec("ALTER TABLE request_logs DROP COLUMN result_category");
    legacy.close();
    logger = new RequestLogger(20, database);
    try {
      expect(logger.recent()[0].result_category).toBeNull();
      logger.add({ ...logEntry(1), status: 429, result_category: "rate_limit" });
      logger.add({ ...logEntry(2), result_category: "success" });
      expect(logger.recent().map((entry) => entry.result_category)).toEqual(["success", "rate_limit", null]);
      expect(logger.page({ limit: 20, offset: 0, resultCategory: "rate_limit" }).logs.map((entry) => entry.request_id))
        .toEqual(["request-1"]);
      expect(logger.page({ limit: 20, offset: 0, resultCategory: null }).logs.map((entry) => entry.request_id))
        .toEqual(["request-0"]);
      expect(logger.page({ limit: 20, offset: 0, resultCategory: "success" }).total).toBe(1);
    } finally { logger.close(); }
  });

  it("does not checkpoint for deferred maintenance while below the storage cap", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-checkpoint-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(20, path.join(dir, "logs.sqlite"), { deferStoragePrune: true });
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      for (let index = 0; index < 3; index++) {
        logger.add(logEntry(index));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(logger.page({ limit: 20, offset: 0 }).total).toBe(3);
      expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
      expect(prepare.mock.calls.filter(([sql]) => sql.includes("wal_checkpoint"))).toHaveLength(0);
    } finally {
      prepare.mockRestore();
      logger.close();
    }
  });

  it("keeps analytics drilldown, SQL facets, pagination and live inserts in the same exact scope", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-drilldown-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(20, path.join(dir, "logs.sqlite"));
    const from = "2026-09-29T00:00:00.000Z";
    const to = "2026-09-30T00:00:00.000Z";
    const entries = [
      { ...logEntry(0), time: from, response_model: "exact", response_model_source: "upstream" as const },
      { ...logEntry(1), time: from, response_model: null, target_model: "exact", response_model_source: "target_fallback" as const, route: "claude" as const, status: 502 },
      { ...logEntry(2), time: from, response_model: "exact-extra" },
      { ...logEntry(3), time: to, response_model: "exact" },
      { ...logEntry(4), time: from, response_model: null, response_model_source: "unavailable" as const },
      { ...logEntry(5), time: from, response_model: "exact", upstream_host: "other.invalid" }
    ];
    try {
      entries.forEach((entry) => logger.add(entry));
      for (const model of [undefined, null, "exact", "exact-extra", "' OR 1=1 --"]) {
        const drilldown = { from, to, ...(model !== undefined ? { model } : {}) };
        for (const host of [undefined, entries[0].upstream_host]) {
          const page = logger.page({ limit: 20, offset: 0, host, drilldown });
          const live = entries.reduce((current, entry) => mergeLiveLogPage(current, entry,
            { route: "all", status: "all", host: host ?? ALL_HOSTS_FILTER, search: "", drilldown }, "insert"), emptyLogPage(20));
          expect(page.logs.map((entry) => entry.request_id)).toEqual(live.logs.map((entry) => entry.request_id));
          expect(page.total).toBe(live.total);
          expect(page.counts).toEqual(live.counts);
          expect(page.status_counts).toEqual(live.status_counts);
          expect(page.host_counts).toEqual(live.host_counts);
          if (model === "exact" && host) {
            expect(page.total).toBe(2);
            expect(logger.page({ limit: 1, offset: 1, host, drilldown }).logs[0].request_id).toBe(entries[0].request_id);
          }
        }
      }
    } finally { logger.close(); }
  });

  it("matches HTTP and live search literally, including SQL wildcards and case folding", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-search-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(20, path.join(dir, "logs.sqlite"));
    const models = ["gpt-test", "gpt_test", "gpt%test", "gpt\\test", "Ä-test", "ä-test"];
    const entries = models.map((model, index) => ({ ...logEntry(index), source_model: model, target_model: model }));
    try {
      for (const entry of entries) logger.add(entry);
      for (const search of ["gpt_test", "%", "\\", "GpT", "Ä", "ä", "absent"]) {
        const page = logger.page({ limit: 20, offset: 0, search });
        const live = entries.reduce((current, entry) =>
          mergeLiveLogPage(current, entry, { route: "all", status: "all", host: ALL_HOSTS_FILTER, search }), emptyLogPage(20));
        expect(page.logs.map((entry) => entry.request_id)).toEqual(live.logs.map((entry) => entry.request_id));
        expect(page.total).toBe(live.total);
        expect(page.counts).toEqual(live.counts);
        expect(page.status_counts).toEqual(live.status_counts);
        if (search !== "GpT" && search !== "absent") expect(page.total).toBe(1);
      }
    } finally { logger.close(); }
  });

  it("matches route, display and error metadata consistently in SQLite and live search", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-search-metadata-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(20, path.join(dir, "logs.sqlite"));
    const entry: RequestLogEntry = {
      ...logEntry(0),
      request_id: "request-id-marker",
      route: "claude",
      method: "PATCH",
      request_type: "stream",
      reasoning_effort: "high",
      source_model: "source-model-marker",
      target_model: "target-model-marker",
      response_model: "declared-response-marker",
      compaction_mode: "remote_v2",
      stream_outcome: "upstream_http_error",
      claude_scene: "web_search",
      upstream_host: "host-marker.invalid",
      key_name: "key-label-marker",
      profile_id: "profile-id-marker",
      profile_name: "Profile Name Marker",
      error_summary: "unique-error-marker",
      status: 502
    };
    try {
      logger.add(entry);
      for (const search of [
        "PATCH", "stream", "high", "source-model-marker", "target-model-marker",
        "declared-response-marker", "remote_v2", "upstream_http_error", "web_search",
        "host-marker", "key-label-marker", "profile-id-marker", "Profile Name Marker",
        "unique-error-marker", "request-id-marker"
      ]) {
        const page = logger.page({ limit: 20, offset: 0, search });
        const live = mergeLiveLogPage(emptyLogPage(20), entry, { route: "all", status: "all", host: ALL_HOSTS_FILTER, search });
        expect(page.total, search).toBe(1);
        expect(live.total, search).toBe(1);
        expect(page.logs.map((item) => item.request_id), search).toEqual(["request-id-marker"]);
      }
      expect(logger.page({ limit: 20, offset: 0, search: "absent-marker" }).total).toBe(0);
    } finally { logger.close(); }
  });

  it("emits one storage-pruned event for a changed deferred pass and none for a no-op", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-prune-event-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(200, path.join(dir, "logs.sqlite"), { maxDatabaseBytes: Infinity, deferStoragePrune: true });
    const notify = vi.fn();
    logger.addEventListener("storage-pruned", notify);
    try {
      for (let index = 0; index < 150; index++) logger.add(logEntry(index, "body".repeat(1_000)));
      const pruned = new Promise<void>((resolve) => logger.addEventListener("storage-pruned", () => resolve(), { once: true }));
      logger.configure({ keepRecent: 200, maxDatabaseBytes: 128 * 1024 });
      await pruned;
      expect(logger.page({ limit: 200, offset: 0 }).total).toBeLessThan(150);
      expect(notify).toHaveBeenCalledTimes(1);
      logger.configure({ keepRecent: 200, maxDatabaseBytes: 10 * 1024 * 1024 });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(notify).toHaveBeenCalledTimes(1);
    } finally { logger.close(); }
  });

  it.each(["continue", "close", "disable", "new-write"] as const)("yields after a committed body purge and handles %s between maintenance steps", async (action) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-prune-step-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "logs.sqlite");
    const logger = new RequestLogger(200, databasePath, { maxDatabaseBytes: Infinity, deferStoragePrune: true });
    for (let index = 0; index < 150; index++) logger.add(logEntry(index, "x".repeat(4000)));
    const order: string[] = [];
    const prepare = DatabaseSync.prototype.prepare;
    const exec = DatabaseSync.prototype.exec;
    let inserted = false;
    const prepared = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      const statement = prepare.call(this, sql);
      if (/UPDATE request_logs\s+SET\s+incoming_request_body/.test(sql)) {
        const run = statement.run.bind(statement);
        vi.spyOn(statement, "run").mockImplementation((...args) => {
          const result = run(...args);
          if (Number(result.changes) > 0) {
            order.push("clear");
            setImmediate(() => {
              order.push("tick");
              if (action === "close") logger.close();
              if (action === "disable") logger.configure({ keepRecent: 200, maxDatabaseBytes: Infinity });
              if (action === "new-write" && !inserted) {
                inserted = true;
                logger.add(logEntry(151, "x".repeat(256 * 1024)));
              }
            });
          }
          return result;
        });
      }
      return statement;
    });
    const executed = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.startsWith("PRAGMA incremental_vacuum(")) order.push("reclaim");
      return exec.call(this, sql);
    });
    const notify = vi.fn();
    logger.addEventListener("storage-pruned", notify);
    try {
      logger.configure({ keepRecent: 200, maxDatabaseBytes: 512 * 1024 });
      await vi.waitFor(() => expect(notify).toHaveBeenCalled(), { interval: 5, timeout: 2000 });
      expect(order.slice(0, 2)).toEqual(["clear", "tick"]);
      if (action === "close" || action === "disable") {
        expect(order).not.toContain("reclaim");
      } else {
        await vi.waitFor(() => expect(databaseFootprintBytes(databasePath)).toBeLessThanOrEqual(512 * 1024), { interval: 5 });
        expect(order).toContain("reclaim");
      }
      const inspect = new DatabaseSync(databasePath);
      try {
        expect(inspect.prepare("SELECT COUNT(*) AS count FROM request_logs").get()!.count).toBe(action === "new-write" ? 151 : 150);
        expect(inspect.prepare("SELECT COUNT(incoming_request_body) AS count FROM request_logs").get()!.count).toBe(0);
      } finally { inspect.close(); }
      expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(action === "new-write" ? 2 : 1), { interval: 5 });
    } finally {
      prepared.mockRestore();
      executed.mockRestore();
      logger.close();
    }
  });

  it("defaults the persisted SQLite database cap to 1 GiB", () => {
    expect(DEFAULT_MAX_LOG_DATABASE_BYTES).toBe(1024 * 1024 * 1024);
  });

  it.each([false, true])("makes quota progress during metadata-only inserts with previously purged rows=%s", async (previouslyPurged) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-prune-progress-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "logs.sqlite");
    const logger = new RequestLogger(200, databasePath, { maxDatabaseBytes: Infinity, deferStoragePrune: true });
    for (let index = 0; index < 150; index++) logger.add({
      ...logEntry(index), request_summary: "x".repeat(4000), body_status: previouslyPurged && index === 0 ? "purged" : "none"
    });
    const scheduled = new Set<NodeJS.Immediate>();
    let stopped = false;
    let writes = 0;
    const prepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      const statement = prepare.call(this, sql);
      if (sql === "PRAGMA wal_checkpoint(TRUNCATE);") {
        const get = statement.get.bind(statement);
        vi.spyOn(statement, "get").mockImplementation((...args) => {
          const result = get(...args);
          const immediate = setImmediate(() => {
            scheduled.delete(immediate);
            if (!stopped) logger.add(logEntry(1000 + writes++));
          });
          scheduled.add(immediate);
          return result;
        });
      }
      return statement;
    });
    const notify = vi.fn(() => { stopped = true; });
    logger.addEventListener("storage-pruned", notify);
    try {
      logger.configure({ keepRecent: 200, maxDatabaseBytes: 128 * 1024 });
      await vi.waitFor(() => expect(notify).toHaveBeenCalled(), { interval: 5, timeout: 1000 });
      expect(writes).toBeGreaterThan(0);
      await vi.waitFor(() => expect(databaseFootprintBytes(databasePath)).toBeLessThanOrEqual(128 * 1024), { interval: 5 });
      expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
    } finally {
      stopped = true;
      for (const immediate of scheduled) clearImmediate(immediate);
      spy.mockRestore();
      logger.close();
    }
  });

  it("persists only hashed provider-state bindings across logger restarts", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-binding-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const sessionKey = "private-session-identity";
    const identityHashes = providerStateBindingIdentityHashes({ sessionKey });
    const logger = new RequestLogger(2, databasePath);

    expect(logger.rememberProviderStateBinding(identityHashes, {
      stateDomainId: "provider-a",
      profileId: "profile-a",
      generation: 3
    }, 1_000)).toBe(true);
    expect(logger.findProviderStateBinding(identityHashes, 2_000)).toMatchObject({
      stateDomainId: "provider-a",
      profileId: "profile-a",
      generation: 3
    });
    expect(logger.rememberProviderStateBinding(identityHashes, {
      stateDomainId: "stale-provider",
      profileId: "stale-profile",
      generation: 2
    }, 1_500, 3_000)).toBe(true);
    expect(logger.findProviderStateBinding(identityHashes, 2_000)).toMatchObject({
      stateDomainId: "provider-a",
      profileId: "profile-a",
      generation: 3
    });
    logger.close();

    const databaseText = await readFile(databasePath);
    expect(databaseText.includes(Buffer.from(sessionKey))).toBe(false);

    const reopened = new RequestLogger(2, databasePath);
    try {
      expect(reopened.findProviderStateBinding(identityHashes, 2_000)).toMatchObject({
        stateDomainId: "provider-a",
        profileId: "profile-a",
        generation: 3
      });
    } finally {
      reopened.close();
    }
  });

  it("persists bounded provider-state recovery evidence without its source values", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-evidence-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const privateDomain = "private-provider-domain";
    const evidenceKey = providerStateTargetHealthKey({
      targetStateDomain: privateDomain,
      model: "private-model",
      endpoint: "responses",
      resourceHash: "private-resource"
    });
    const logger = new RequestLogger(2, databasePath);

    for (const version of ["target_health", "target_health_v2"]) {
      const legacyKey = `sha256:${createHash("sha256")
        .update([version, privateDomain, "private-model", "responses"].join("\0")).digest("hex")}`;
      logger.rememberProviderStateRecoveryEvidence(legacyKey, "target_health", 1_000, 100);
      expect(logger.hasProviderStateRecoveryEvidence(legacyKey, 101)).toBe(true);
    }
    expect(logger.hasProviderStateRecoveryEvidence(evidenceKey, 101)).toBe(false);
    expect(logger.rememberProviderStateRecoveryEvidence(
      evidenceKey,
      "target_health",
      1_000,
      100
    )).toBe(1);
    expect(logger.hasProviderStateRecoveryEvidence(evidenceKey, 1_099)).toBe(true);
    logger.close();

    const databaseText = await readFile(databasePath);
    expect(databaseText.includes(Buffer.from(privateDomain))).toBe(false);
    expect(databaseText.includes(Buffer.from("private-model"))).toBe(false);
    expect(databaseText.includes(Buffer.from("private-resource"))).toBe(false);

    const reopened = new RequestLogger(2, databasePath);
    try {
      expect(reopened.hasProviderStateRecoveryEvidence(evidenceKey, 1_099)).toBe(true);
      expect(reopened.hasProviderStateRecoveryEvidence(evidenceKey, 1_100)).toBe(false);
      expect(reopened.rememberProviderStateRecoveryEvidence(
        evidenceKey,
        "legacy_failure",
        1_000,
        2_000
      )).toBe(1);
      expect(reopened.rememberProviderStateRecoveryEvidence(
        evidenceKey,
        "legacy_failure",
        1_000,
        2_500
      )).toBe(2);
    } finally {
      reopened.close();
    }
  });

  it("does not cap persisted SQLite logs by entry count by default", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(2, databasePath);

    try {
      for (let index = 1; index <= 6; index += 1) {
        logger.add(logEntry(index));
      }

      const recent = logger.recent();
      expect(recent.map((entry) => entry.source_model)).toEqual(["gpt-5.6", "gpt-5.5"]);

      const page = logger.page({ limit: 10, offset: 0 });
      expect(page.all_total).toBe(6);
      expect(page.total).toBe(6);
      expect(page.logs.map((entry) => entry.source_model)).toEqual([
        "gpt-5.6",
        "gpt-5.5",
        "gpt-5.4",
        "gpt-5.3",
        "gpt-5.2",
        "gpt-5.1"
      ]);
    } finally {
      logger.close();
    }
  });

  it("tracks body lifecycle for new and legacy persisted rows", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const legacyDb = new DatabaseSync(databasePath);

    try {
      legacyDb.exec(`
        CREATE TABLE request_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          time TEXT NOT NULL,
          route TEXT NOT NULL,
          method TEXT NOT NULL,
          path TEXT NOT NULL,
          incoming_request_body TEXT,
          source_model TEXT,
          target_model TEXT,
          status INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          upstream_host TEXT NOT NULL,
          request_id TEXT NOT NULL
        );
      `);
      legacyDb
        .prepare(
          `
            INSERT INTO request_logs (
              time,
              route,
              method,
              path,
              incoming_request_body,
              source_model,
              target_model,
              status,
              duration_ms,
              upstream_host,
              request_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
        )
        .run(
          "2026-01-01T00:00:00.000Z",
          "primary",
          "POST",
          "/v1/responses",
          "{\"legacy\":true}",
          "gpt-5.5",
          "gpt-5.5",
          200,
          1,
          "legacy.example",
          "legacy-body"
        );
    } finally {
      legacyDb.close();
    }

    const logger = new RequestLogger(10, databasePath);
    try {
      expect(logger.getByRequestId("legacy-body")).toMatchObject({
        status: "found",
        entry: {
          body_status: "present"
        }
      });

      logger.add(logEntry(1, "{\"new\":true}"));
      logger.add(logEntry(2));

      expect(logger.getByRequestId("request-1")).toMatchObject({
        status: "found",
        entry: {
          body_status: "present"
        }
      });
      expect(logger.getByRequestId("request-2")).toMatchObject({
        status: "found",
        entry: {
          body_status: "none"
        }
      });
    } finally {
      logger.close();
    }
  });

  it("builds facet summaries for existing databases and keeps them updated", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const seedingLogger = new RequestLogger(10, databasePath);

    try {
      seedingLogger.add({
        ...logEntry(1),
        route: "primary",
        upstream_host: "primary.example"
      });
      seedingLogger.add({
        ...logEntry(2),
        status: 500,
        error_summary: "upstream failed"
      });
    } finally {
      seedingLogger.close();
    }

    const legacyDb = new DatabaseSync(databasePath);
    try {
      legacyDb.exec(`
        DROP TRIGGER trg_request_log_facets_insert;
        DROP TRIGGER trg_request_log_facets_delete;
        DROP TABLE request_log_facets;
      `);
    } finally {
      legacyDb.close();
    }

    const logger = new RequestLogger(10, databasePath);
    try {
      expect(logger.page({ limit: 10, offset: 0 })).toMatchObject({
        total: 2,
        all_total: 2,
        counts: {
          all: 2,
          primary: 1,
          compact: 1,
          claude: 0
        },
        status_counts: {
          all: 2,
          normal: 1,
          error: 1
        }
      });
      expect(logger.page({ status: "error", limit: 10, offset: 0 })).toMatchObject({
        total: 1,
        all_total: 2
      });

      logger.add({
        ...logEntry(3),
        route: "claude",
        upstream_host: "claude.example"
      });
      expect(logger.page({ limit: 10, offset: 0 })).toMatchObject({
        total: 3,
        all_total: 3,
        counts: {
          all: 3,
          primary: 1,
          compact: 1,
          claude: 1
        }
      });
    } finally {
      logger.close();
    }
  });

  it("rebuilds facet status classification when the persisted formula is stale", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const seedingLogger = new RequestLogger(10, databasePath);

    try {
      seedingLogger.add({
        ...logEntry(1),
        route: "claude",
        request_type: "stream",
        status: 200,
        stream_outcome: "upstream_stream_error",
        input_tokens: 12,
        output_tokens: 4,
        total_tokens: 16,
        error_summary: "provider stream error",
        upstream_response_truncated: true
      });
    } finally {
      seedingLogger.close();
    }

    const staleDb = new DatabaseSync(databasePath);
    try {
      staleDb.exec(`
        UPDATE request_log_facets SET log_status = 'normal';
        UPDATE request_log_internal_state
        SET value = '1'
        WHERE key = 'facet_classification_version';
      `);
    } finally {
      staleDb.close();
    }

    const logger = new RequestLogger(10, databasePath);
    try {
      expect(logger.page({ limit: 10, offset: 0 })).toMatchObject({
        status_counts: {
          all: 1,
          normal: 0,
          error: 1
        },
        logs: [expect.objectContaining({
          stream_outcome: "upstream_stream_error",
          upstream_response_truncated: true
        })]
      });
    } finally {
      logger.close();
    }
  });

  it("records request start time instead of log write time", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(2, databasePath);
    const startedAtIso = "2026-06-12T04:04:52.000Z";
    const completedAtIso = "2026-06-12T04:05:03.000Z";

    try {
      const entry = addLog(logger, {
        route: "compact",
        req: {
          method: "POST",
          headers: { "user-agent": "CompactGateTest/1.0" }
        } as IncomingMessage,
        url: new URL("http://compactgate.local/v1/responses/compact"),
        status: 200,
        startedAt: performance.now(),
        startedAtIso,
        completedAtIso,
        endpoint: "/responses/compact",
        requestType: "http",
        reasoningEffort: null,
        requestSummary: null,
        incomingRequestBody: Buffer.alloc(0),
        upstreamRequestBody: Buffer.alloc(0),
        upstreamResponseBody: Buffer.from("{}"),
        clientResponseBody: null,
        persistBody: false,
        keyName: null,
        upstreamHost: "compact.example",
        requestId: "request-start-time",
        sourceModel: "gpt-5.5",
        targetModel: "gpt-5.5-openai-compact",
        firstTokenMs: null,
        usage: emptyUsageMetrics(),
        errorSummary: null,
        compactResponseNormalized: false,
        compactResponseNormalizeReason: null,
        compactResponseSyntheticSource: null,
        capturePath: null,
        captureStatus: "none"
      });

      expect(entry.time).toBe(startedAtIso);
      expect(entry.completed_at).toBe(completedAtIso);
      expect(logger.recent()[0].time).toBe(startedAtIso);
      expect(logger.recent()[0].completed_at).toBe(completedAtIso);
    } finally {
      logger.close();
    }
  });

  it("truncates persisted bodies so one oversized request cannot flood the database", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(2, databasePath);
    // The Claude route accepts 100 MiB, well past the 8 MiB persistence cap.
    const oversizedBody = Buffer.from("a".repeat(9 * 1024 * 1024));

    try {
      const entry = addLog(logger, {
        route: "primary",
        req: {
          method: "POST",
          headers: { "user-agent": "CompactGateTest/1.0" }
        } as IncomingMessage,
        url: new URL("http://compactgate.local/v1/messages"),
        status: 200,
        startedAt: performance.now(),
        startedAtIso: "2026-06-12T04:04:52.000Z",
        completedAtIso: "2026-06-12T04:05:03.000Z",
        endpoint: "/messages",
        requestType: "http",
        reasoningEffort: null,
        requestSummary: null,
        incomingRequestBody: oversizedBody,
        upstreamRequestBody: Buffer.alloc(0),
        upstreamResponseBody: Buffer.from("{}"),
        clientResponseBody: null,
        persistBody: true,
        keyName: null,
        upstreamHost: "primary.example",
        requestId: "oversized-body",
        sourceModel: null,
        targetModel: null,
        firstTokenMs: null,
        usage: emptyUsageMetrics(),
        errorSummary: null,
        compactResponseNormalized: false,
        compactResponseNormalizeReason: null,
        compactResponseSyntheticSource: null,
        capturePath: null,
        captureStatus: "none"
      });

      expect(entry.incoming_request_body?.length).toBeLessThan(oversizedBody.byteLength);
      expect(entry.incoming_request_body).toContain("body truncated at");
      // Small bodies stay byte-for-byte intact — the cap must not rewrite them.
      expect(entry.upstream_response_body).toBe("{}");
    } finally {
      logger.close();
    }
  });

  it("extracts response model from streamed Responses API events", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(2, databasePath);
    const upstreamResponseBody = [
      "event: response.created",
      "data: {\"type\":\"response.created\",\"response\":{\"model\":\"gpt-5.5\",\"status\":\"in_progress\"}}",
      "",
      "event: response.completed",
      "data: {\"type\":\"response.completed\",\"response\":{\"model\":\"gpt-5.5-2026-04-23\",\"status\":\"completed\"}}",
      ""
    ].join("\n");

    try {
      const entry = addLog(logger, {
        route: "primary",
        req: {
          method: "POST",
          headers: { "user-agent": "CompactGateTest/1.0" }
        } as IncomingMessage,
        url: new URL("http://compactgate.local/v1/responses"),
        status: 200,
        startedAt: performance.now(),
        startedAtIso: "2026-06-12T04:04:52.000Z",
        completedAtIso: "2026-06-12T04:05:03.000Z",
        endpoint: "/responses",
        requestType: "stream",
        reasoningEffort: null,
        requestSummary: null,
        incomingRequestBody: Buffer.alloc(0),
        upstreamRequestBody: Buffer.alloc(0),
        upstreamResponseBody: Buffer.from(upstreamResponseBody),
        clientResponseBody: null,
        persistBody: false,
        keyName: null,
        upstreamHost: "primary.example",
        requestId: "response-model-stream",
        sourceModel: "gpt-5.5",
        targetModel: "gpt-5.5",
        firstTokenMs: 12,
        usage: emptyUsageMetrics(),
        errorSummary: null,
        compactResponseNormalized: false,
        compactResponseNormalizeReason: null,
        compactResponseSyntheticSource: null,
        capturePath: null,
        captureStatus: "none"
      });

      expect(entry.response_model).toBe("gpt-5.5-2026-04-23");
      expect(entry.response_model_source).toBe("upstream");
      expect(entry.effective_response_model).toBe("gpt-5.5-2026-04-23");
      expect(logger.recent()[0].response_model).toBe("gpt-5.5-2026-04-23");
      expect(logger.recent()[0].response_model_source).toBe("upstream");
      expect(logger.recent()[0].effective_response_model).toBe("gpt-5.5-2026-04-23");
    } finally {
      logger.close();
    }
  });

  it("projects the effective target model and forked Codex client for a successful V2 compaction", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(2, path.join(dir, "compactgate-logs.sqlite"));

    try {
      const entry = addLog(logger, {
        route: "compact",
        compactionMode: "remote_v2",
        compactionDetectionSource: "input",
        req: {
          method: "POST",
          headers: { "user-agent": "codex-tui/0.144.1-cometix (Mac OS 15.0.1; arm64)" }
        } as IncomingMessage,
        url: new URL("http://compactgate.local/v1/responses"),
        status: 200,
        upstreamStatus: 200,
        streamTerminalEvent: "response.completed",
        streamOutcome: "success",
        startedAt: performance.now(),
        startedAtIso: "2026-07-19T00:00:00.000Z",
        completedAtIso: "2026-07-19T00:01:00.000Z",
        endpoint: "/responses",
        requestType: "stream",
        reasoningEffort: null,
        requestSummary: "input 334 · compactions 1",
        incomingRequestBody: Buffer.alloc(0),
        upstreamRequestBody: Buffer.alloc(0),
        upstreamResponseBody: Buffer.from("event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"),
        clientResponseBody: null,
        persistBody: false,
        keyName: null,
        upstreamHost: "primary.example",
        requestId: "response-model-v2-fallback",
        sourceModel: "gpt-5.6-sol",
        targetModel: "gpt-5.6-sol",
        firstTokenMs: 10,
        usage: emptyUsageMetrics(),
        errorSummary: null,
        compactResponseNormalized: false,
        compactResponseNormalizeReason: null,
        compactResponseSyntheticSource: null,
        capturePath: null,
        captureStatus: "none"
      });

      expect(entry.response_model).toBeNull();
      expect(entry.response_model_source).toBe("target_fallback");
      expect(entry.effective_response_model).toBe("gpt-5.6-sol");
      expect(entry.codex_client).toMatchObject({
        raw_version: "0.144.1-cometix",
        base_version: "0.144.1",
        variant: "cometix",
        is_fork: true
      });
      expect(logger.recent()[0]).toMatchObject({
        effective_response_model: "gpt-5.6-sol",
        codex_client: { raw_version: "0.144.1-cometix", variant: "cometix" }
      });
    } finally {
      logger.close();
    }
  });

  it("backfills missing response model values from persisted response bodies", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const seedingLogger = new RequestLogger(2, databasePath);

    try {
      seedingLogger.add(logEntry(1, JSON.stringify({ model: "gpt-5.5-actual" })));
    } finally {
      seedingLogger.close();
    }

    const db = new DatabaseSync(databasePath);
    try {
      db.prepare("UPDATE request_logs SET response_model = NULL").run();
    } finally {
      db.close();
    }

    const reopenedLogger = new RequestLogger(2, databasePath);
    try {
      expect(reopenedLogger.recent()[0].response_model).toBe("gpt-5.5-actual");
      expect(reopenedLogger.recent()[0].response_model_source).toBe("upstream");
    } finally {
      reopenedLogger.close();
    }
  });

  it("exposes request log persistence failures through logger health", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(2, databasePath);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(logger.getPersistenceHealth()).toMatchObject({
        database_path: databasePath,
        persist_error_count: 0,
        last_persist_error: null,
        last_persist_error_at: null
      });

      logger.close();
      logger.add(logEntry(1));

      const health = logger.getPersistenceHealth();
      expect(health.database_path).toBe(databasePath);
      expect(health.persist_error_count).toBe(1);
      expect(health.last_persist_error).toContain("persist request log");
      expect(health.last_persist_error_at).toEqual(expect.any(String));
    } finally {
      consoleError.mockRestore();
      logger.close();
    }
  });

  it("keeps bodies when a checkpoint alone brings the database below its cap", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-wal-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "logs.sqlite");
    const logger = new RequestLogger(30, databasePath, { maxDatabaseBytes: Infinity });
    const db = new DatabaseSync(databasePath);
    try {
      for (let index = 1; index <= 20; index++) logger.add(logEntry(index, "body".repeat(500)));
      const pages = Number(db.prepare("PRAGMA page_count").get()!.page_count);
      const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
      const cap = pages * pageSize + statSync(`${databasePath}-shm`).size + 8192;
      expect(databaseFootprintBytes(databasePath)).toBeGreaterThan(cap);
      logger.configure({ keepRecent: 30, maxDatabaseBytes: cap });
      const page = logger.page({ limit: 30, offset: 0 });
      expect(page.logs).toHaveLength(20);
      expect(page.logs.every((entry) => entry.body_status === "present")).toBe(true);
      expect(db.prepare("SELECT COUNT(incoming_request_body) AS count FROM request_logs").get()!.count).toBe(20);
      expect(databaseFootprintBytes(databasePath)).toBeLessThanOrEqual(cap);
    } finally {
      db.close();
      logger.close();
    }
  });

  it("reports an unfinished checkpoint instead of pruning bodies from an inflated footprint", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-wal-busy-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"), { maxDatabaseBytes: Infinity });
    logger.add(logEntry(1, "preserve this body"));
    const prepare = DatabaseSync.prototype.prepare;
    const checkpointGets: Array<() => void> = [];
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      const statement = prepare.call(this, sql);
      if (sql === "PRAGMA wal_checkpoint(TRUNCATE);") {
        const get = vi.spyOn(statement, "get").mockReturnValue({ busy: 1, log: 4, checkpointed: 0 });
        checkpointGets.push(() => get.mockRestore());
      }
      return statement;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      logger.configure({ keepRecent: 10, maxDatabaseBytes: 1 });
      expect(logger.page({ limit: 10, offset: 0 }).logs[0]?.body_status).toBe("present");
      expect(logger.getPersistenceHealth().last_persist_error).toContain("checkpoint is busy");
    } finally {
      checkpointGets.forEach((restore) => restore());
      spy.mockRestore();
      error.mockRestore();
      logger.close();
    }
  });

  it("purges stored bodies before deleting metadata when the database exceeds the byte cap", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    // 128 KiB leaves room for the two partial profile/scene indexes while still forcing body purges.
    const maxDatabaseBytes = 128 * 1024;
    const logger = new RequestLogger(10, databasePath, {
      maxDatabaseBytes
    });

    try {
      for (let index = 1; index <= 6; index += 1) {
        logger.add(logEntry(index, "x".repeat(16 * 1024)));
      }

      const page = logger.page({ limit: 10, offset: 0 });
      expect(page.all_total).toBe(6);
      expect(page.logs[0].source_model).toBe("gpt-5.6");
      expect(page.logs.every((entry) => entry.body_status === "purged")).toBe(true);
      expect(databaseFootprintBytes(databasePath)).toBeLessThanOrEqual(maxDatabaseBytes);

      const db = new DatabaseSync(databasePath);
      try {
        const row = db
          .prepare(
            `
              SELECT
                COUNT(*) AS row_count,
                COUNT(incoming_request_body) AS incoming_body_count,
                COUNT(upstream_request_body) AS upstream_request_body_count,
                COUNT(upstream_response_body) AS upstream_response_body_count,
                COUNT(client_response_body) AS client_response_body_count
              FROM request_logs
            `
          )
          .get() as Record<string, number>;
        expect(row).toMatchObject({
          row_count: 6,
          incoming_body_count: 0,
          upstream_request_body_count: 0,
          upstream_response_body_count: 0,
          client_response_body_count: 0
        });
      } finally {
        db.close();
      }
    } finally {
      logger.close();
    }
  });

  it("purges persisted bodies explicitly without deleting metadata rows", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath, {
      maxDatabaseBytes: 10 * 1024 * 1024
    });
    const notify = vi.fn();
    logger.addEventListener("storage-pruned", notify);

    try {
      logger.add(logEntry(1, "body-1"));
      logger.add(logEntry(2, "body-2"));
      logger.add(logEntry(3));

      const result = await logger.purgeStoredBodies();
      expect(result).toMatchObject({
        rows_cleared: 2,
        row_count_before: 3,
        row_count_after: 3
      });
      expect(result.database_bytes_after).toBeLessThanOrEqual(result.database_bytes_before);
      expect(logger.page({ limit: 10, offset: 0 }).logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ request_id: "request-1", body_status: "purged" }),
          expect.objectContaining({ request_id: "request-2", body_status: "purged" }),
          expect.objectContaining({ request_id: "request-3", body_status: "none" })
        ])
      );

      expect(await logger.purgeStoredBodies()).toMatchObject({
        rows_cleared: 0,
        row_count_before: 3,
        row_count_after: 3
      });
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      logger.close();
    }
  });

  it("retries space reclamation after committed body removal without deleting metadata or notifying twice", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-purge-busy-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "logs.sqlite");
    const logger = new RequestLogger(10, databasePath, { maxDatabaseBytes: Infinity });
    const reader = new DatabaseSync(databasePath);
    const notify = vi.fn();
    logger.addEventListener("storage-pruned", notify);
    try {
      logger.add(logEntry(1, "x".repeat(1024 * 1024)));
      await logger.statsAsync({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" });
      reader.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN;");
      reader.prepare("SELECT COUNT(*) FROM request_logs").get();
      await expect(logger.purgeStoredBodies()).rejects.toThrow(/Cleared bodies from 1 log rows.*SQLite checkpoint is busy/);
      expect(logger.page({ limit: 10, offset: 0 }).logs[0]?.body_status).toBe("purged");
      expect(notify).toHaveBeenCalledTimes(1);
      reader.exec("ROLLBACK;");
      expect(Number(reader.prepare("PRAGMA freelist_count;").get()?.freelist_count)).toBeGreaterThan(0);
      const retry = await logger.purgeStoredBodies();
      expect(retry).toMatchObject({ rows_cleared: 0, row_count_before: 1, row_count_after: 1 });
      expect(Number(reader.prepare("PRAGMA freelist_count;").get()?.freelist_count)).toBe(0);
      expect(retry.database_bytes_after).toBeLessThan(retry.database_bytes_before);
      expect(notify).toHaveBeenCalledTimes(1);
      expect((await logger.statsAsync({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" })).summary.requests).toBe(1);
    } finally { reader.close(); await logger.close(); }
  }, 10_000);

  it("skips startup storage pruning when deferred mode is enabled", async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const loggerPrototype = RequestLogger.prototype as unknown as {
      prunePersistedStorage(): void;
    };
    const pruneSpy = vi.spyOn(loggerPrototype, "prunePersistedStorage");
    const logger = new RequestLogger(10, databasePath, {
      maxDatabaseBytes: 1024,
      deferStoragePrune: true
    });

    try {
      expect(pruneSpy).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      expect(pruneSpy).not.toHaveBeenCalled();
    } finally {
      logger.close();
      pruneSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("normalizes unsafe page offsets before querying SQLite", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(3, databasePath);

    try {
      for (let index = 1; index <= 3; index += 1) {
        logger.add(logEntry(index));
      }

      const page = logger.page({ limit: 1, offset: 1e30 });
      expect(page.offset).toBe(0);
      expect(page.logs).toHaveLength(1);
      expect(page.logs[0].source_model).toBe("gpt-5.3");
      expect(page.has_more).toBe(true);
    } finally {
      logger.close();
    }
  });

  it("ignores malformed persisted numeric log fields", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const initializingLogger = new RequestLogger(3, databasePath);
    initializingLogger.close();

    const db = new DatabaseSync(databasePath);
    try {
      db.prepare(
        `
          INSERT INTO request_logs (
            time,
            route,
            method,
            path,
            endpoint,
            request_type,
            status,
            duration_ms,
            first_token_ms,
            input_tokens,
            output_tokens,
            cached_input_tokens,
            cached_output_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens,
            reasoning_tokens,
            total_tokens,
            upstream_host,
            request_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      ).run(
        new Date().toISOString(),
        "primary",
        "POST",
        "/v1/responses",
        "/responses",
        "http",
        200,
        7,
        "0x5",
        "123",
        "0x10",
        "",
        "  ",
        "12.5",
        "-1",
        "10tokens",
        "0x20",
        "legacy.example",
        "legacy-malformed-numbers"
      );
    } finally {
      db.close();
    }

    const reopenedLogger = new RequestLogger(3, databasePath);
    try {
      const [entry] = reopenedLogger.page({ limit: 1, offset: 0 }).logs;
      expect(entry).toMatchObject({
        input_tokens: 123,
        response_model: null,
        first_token_ms: null,
        output_tokens: null,
        cached_input_tokens: null,
        cached_output_tokens: null,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
        reasoning_tokens: null,
        total_tokens: null
      });
    } finally {
      reopenedLogger.close();
    }
  });

  it("normalizes malformed persisted required numeric log fields", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const initializingLogger = new RequestLogger(3, databasePath);
    initializingLogger.close();

    const db = new DatabaseSync(databasePath);
    try {
      db.prepare(
        `
          INSERT INTO request_logs (
            time,
            route,
            method,
            path,
            endpoint,
            request_type,
            status,
            duration_ms,
            upstream_host,
            request_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      ).run(
        new Date().toISOString(),
        "primary",
        "POST",
        "/v1/responses",
        "/responses",
        "http",
        "0x1f4",
        "12.5",
        "legacy.example",
        "legacy-malformed-required-numbers"
      );
    } finally {
      db.close();
    }

    const reopenedLogger = new RequestLogger(3, databasePath);
    try {
      const [entry] = reopenedLogger.page({ limit: 1, offset: 0 }).logs;
      expect(entry.status).toBe(0);
      expect(entry.duration_ms).toBe(0);
      expect(Number.isFinite(entry.status)).toBe(true);
      expect(Number.isFinite(entry.duration_ms)).toBe(true);
    } finally {
      reopenedLogger.close();
    }
  });
});

function logEntry(index: number, body = ""): RequestLogEntry {
  return {
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    completed_at: new Date(Date.UTC(2026, 0, 1, 0, 1, index)).toISOString(),
    route: "compact",
    method: "POST",
    path: "/v1/responses/compact",
    endpoint: "/responses/compact",
    request_type: "http",
    reasoning_effort: null,
    request_summary: null,
    incoming_request_body: body.length > 0 ? body : null,
    upstream_request_body: body.length > 0 ? body : null,
    upstream_response_body: body.length > 0 ? body : null,
    client_response_body: null,
    body_status: body.length > 0 ? "present" : "none",
    compact_response_normalized: false,
    compact_response_normalize_reason: null,
    compact_response_synthetic_source: null,
    source_model: `gpt-5.${index}`,
    target_model: `gpt-5.${index}-compact`,
    response_model: null,
    status: 200,
    duration_ms: index,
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
    upstream_host: "compact.example",
    user_agent: null,
    key_name: null,
    request_id: `request-${index}`,
    error_summary: null,
    capture_path: null,
    capture_status: "none"
  };
}

describe("getByRequestId", () => {
  it("returns not_found when request_id does not exist", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath);

    try {
      logger.add(logEntry(1));
      expect(logger.getByRequestId("nonexistent")).toEqual({ status: "not_found" });
    } finally {
      logger.close();
    }
  });

  it("returns the entry when exactly one exists", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath);

    try {
      const entry = logEntry(1);
      logger.add(entry);
      const result = logger.getByRequestId(entry.request_id);
      expect(result.status).toBe("found");
      if (result.status === "found") {
        expect(result.entry.request_id).toBe(entry.request_id);
        expect(result.entry.source_model).toBe(entry.source_model);
      }
    } finally {
      logger.close();
    }
  });

  it("preserves duplicate legacy request IDs and reports them as multiple", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`
        CREATE TABLE request_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          time TEXT NOT NULL,
          route TEXT NOT NULL,
          method TEXT NOT NULL,
          path TEXT NOT NULL,
          source_model TEXT,
          target_model TEXT,
          status INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          upstream_host TEXT NOT NULL,
          request_id TEXT NOT NULL
        );
      `);
      const insert = db.prepare(`
        INSERT INTO request_logs (
          time,
          route,
          method,
          path,
          source_model,
          target_model,
          status,
          duration_ms,
          upstream_host,
          request_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let index = 0; index < 2; index += 1) {
        insert.run(
          new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
          "primary",
          "POST",
          "/v1/responses",
          "gpt-test",
          "gpt-test",
          200,
          1,
          "legacy.example",
          "duplicate-request-id"
        );
      }
    } finally {
      db.close();
    }

    const logger = new RequestLogger(10, databasePath);
    try {
      expect(logger.page({ limit: 10, offset: 0 }).all_total).toBe(2);
      expect(logger.getByRequestId("duplicate-request-id")).toEqual({ status: "multiple" });
    } finally {
      logger.close();
    }
  });

  it("uses a non-unique request ID index", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath);
    logger.close();

    const db = new DatabaseSync(databasePath);
    try {
      const indexes = db.prepare("PRAGMA index_list(request_logs)").all() as Array<{
        name: string;
        partial: number;
        unique: number;
      }>;
      expect(indexes.find((index) => index.name === "idx_request_logs_request_id")).toMatchObject({
        unique: 0
      });
      expect(indexes.find((index) => index.name === "idx_request_logs_capture_path")).toMatchObject({
        unique: 0,
        partial: 1
      });
      for (const name of [
        "idx_request_logs_profile_id",
        "idx_request_logs_scene_id"
      ]) {
        expect(indexes.find((index) => index.name === name)).toMatchObject({ unique: 0, partial: 1 });
      }
      expect(indexes.find((index) => index.name === "idx_request_logs_effective_model")).toMatchObject({
        unique: 0,
        partial: 0
      });
    } finally {
      db.close();
    }
  });

  it("creates the effective-model index on an existing database and uses it for model facets and filters", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath);
    logger.close();

    const existing = new DatabaseSync(databasePath);
    try {
      existing.exec("DROP INDEX idx_request_logs_effective_model;");
    } finally {
      existing.close();
    }
    const reopened = new RequestLogger(10, databasePath);
    reopened.close();

    const db = new DatabaseSync(databasePath);
    try {
      const indexes = db.prepare("PRAGMA index_list(request_logs)").all() as Array<{ name: string }>;
      expect(indexes.some((index) => index.name === "idx_request_logs_effective_model")).toBe(true);
      const facetPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT (${LOG_EFFECTIVE_MODEL_SQL}) AS model, COUNT(*) AS total
           FROM request_logs GROUP BY 1 ORDER BY total DESC, model IS NULL, model ASC`
        )
        .all()
        .map((row) => String(row.detail))
        .join(" ");
      expect(facetPlan).toContain("idx_request_logs_effective_model");
      expect(facetPlan).not.toContain("TEMP B-TREE FOR GROUP BY");
      const filterPlan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT id FROM request_logs WHERE (${LOG_EFFECTIVE_MODEL_SQL}) = ?`)
        .all("synthetic-model")
        .map((row) => String(row.detail))
        .join(" ");
      expect(filterPlan).toContain("idx_request_logs_effective_model");
    } finally {
      db.close();
    }
  });
});

describe("getStoredBodies", () => {
  it("returns persisted bodies for present rows, none for metadata-only rows and not_found otherwise", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "compactgate-logs.sqlite"));
    try {
      logger.add({ ...logEntry(1, "{\"stored\":true}"), client_response_body: "{\"reply\":1}" });
      logger.add(logEntry(2));
      expect(logger.getStoredBodies("request-1")).toEqual({
        status: "found",
        bodies: {
          request_id: "request-1",
          body_status: "present",
          incoming_request_body: "{\"stored\":true}",
          upstream_request_body: "{\"stored\":true}",
          upstream_response_body: "{\"stored\":true}",
          client_response_body: "{\"reply\":1}"
        }
      });
      expect(logger.getStoredBodies("request-2")).toEqual({
        status: "found",
        bodies: {
          request_id: "request-2",
          body_status: "none",
          incoming_request_body: null,
          upstream_request_body: null,
          upstream_response_body: null,
          client_response_body: null
        }
      });
      expect(logger.getStoredBodies("missing")).toEqual({ status: "not_found" });
    } finally {
      logger.close();
    }
  });

  it("reports purged rows without returning their cleared columns", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "compactgate-logs.sqlite"));
    try {
      logger.add(logEntry(1, "{\"stored\":true}"));
      await logger.purgeStoredBodies();
      expect(logger.getStoredBodies("request-1")).toEqual({
        status: "found",
        bodies: {
          request_id: "request-1",
          body_status: "purged",
          incoming_request_body: null,
          upstream_request_body: null,
          upstream_response_body: null,
          client_response_body: null
        }
      });
    } finally {
      logger.close();
    }
  });

  it("reports duplicate legacy request IDs as multiple", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`
        CREATE TABLE request_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          time TEXT NOT NULL,
          route TEXT NOT NULL,
          method TEXT NOT NULL,
          path TEXT NOT NULL,
          source_model TEXT,
          target_model TEXT,
          status INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          upstream_host TEXT NOT NULL,
          request_id TEXT NOT NULL
        );
      `);
      const insert = db.prepare(`
        INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let index = 0; index < 2; index += 1) {
        insert.run(new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(), "primary", "POST", "/v1/responses", 200, 1, "legacy.example", "duplicate-body-id");
      }
    } finally {
      db.close();
    }
    const logger = new RequestLogger(10, databasePath);
    try {
      expect(logger.getStoredBodies("duplicate-body-id")).toEqual({ status: "multiple" });
    } finally {
      logger.close();
    }
  });
});

describe("runtime configuration", () => {
  it("applies a lower database byte cap immediately", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath, {
      maxDatabaseBytes: 10 * 1024 * 1024
    });

    try {
      for (let index = 1; index <= 6; index += 1) {
        logger.add(logEntry(index, "x".repeat(16 * 1024)));
      }
      expect(logger.page({ limit: 10, offset: 0 }).all_total).toBe(6);

      const configurableLogger = logger as unknown as {
        configure(options: { keepRecent: number; maxDatabaseBytes: number }): void;
      };
      configurableLogger.configure({
        keepRecent: 10,
        // Includes the two partial profile/scene indexes added with the query indexes.
        maxDatabaseBytes: 128 * 1024
      });

      const page = logger.page({ limit: 10, offset: 0 });
      expect(page.all_total).toBe(6);
      expect(page.logs.every((entry) => entry.body_status === "purged")).toBe(true);
      expect(databaseFootprintBytes(databasePath)).toBeLessThanOrEqual(128 * 1024);
    } finally {
      logger.close();
    }
  });
});

describe("markCapturePurged", () => {
  it("updates capture_status to purged", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath);

    try {
      const entry = {
        ...logEntry(1),
        capture_path: "/path/to/capture.json",
        capture_status: "present" as const
      };
      logger.add(entry);
      logger.markCapturePurged("/path/to/capture.json");
      const result = logger.getByRequestId(entry.request_id);
      if (result.status === "found") {
        expect(result.entry.capture_path).toBeNull();
        expect(result.entry.capture_status).toBe("purged");
      } else {
        throw new Error("Expected found status");
      }
      expect(logger.getCaptureByRequestId(entry.request_id)).toMatchObject({
        status: "found",
        capturePath: null,
        captureStatus: "purged"
      });
    } finally {
      logger.close();
    }
  });
});

describe("capture recovery", () => {
  it("does not revive a purged capture with a late registration", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-capture-settle-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "logs.sqlite"));
    try {
      logger.add({ ...logEntry(1), capture_status: "pending" });
      logger.markCapturePurgedByRequestId("request-1");
      logger.updateCapture("request-1", path.join(dir, "capture.json"), "present");
      expect(logger.getCaptureByRequestId("request-1")).toMatchObject({
        status: "found", capturePath: null, captureStatus: "purged"
      });
    } finally { logger.close(); }
  });

  it("clears pending capture states when reopening the database", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath);
    logger.add({ ...logEntry(1), capture_status: "pending" });
    logger.close();

    const reopenedLogger = new RequestLogger(10, databasePath);
    try {
      const result = reopenedLogger.getByRequestId("request-1");
      expect(result.status).toBe("found");
      if (result.status === "found") {
        expect(result.entry.capture_path).toBeNull();
        expect(result.entry.capture_status).toBe("none");
      }
    } finally {
      reopenedLogger.close();
    }
  });
  it("scopes each facet count to the other filters when a search keyword is active", async () => {
    // Each facet count must exclude the dimension it is counting, otherwise the
    // non-selected route/status/host chips read 0 and the user cannot navigate
    // out of a searched view. The non-search branch does this via
    // buildFacetWhereClause; the search branch used to re-apply everything.
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-facets-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const logger = new RequestLogger(10, path.join(dir, "compactgate-logs.sqlite"));
    try {
      logger.add({ ...logEntry(1), request_id: "needle-a", route: "compact", upstream_host: "compact.example" });
      logger.add({ ...logEntry(2), request_id: "needle-b", route: "compact", upstream_host: "compact.example" });
      logger.add({
        ...logEntry(3),
        request_id: "needle-c",
        route: "primary",
        upstream_host: "primary.example",
        status: 500,
        error_summary: "upstream failed"
      });

      const unfiltered = logger.page({ limit: 10, offset: 0, search: "needle" });
      expect(unfiltered.counts).toMatchObject({ compact: 2, primary: 1 });

      const byRoute = logger.page({ limit: 10, offset: 0, search: "needle", route: "compact" });
      expect(byRoute.logs).toHaveLength(2);
      expect(byRoute.counts).toMatchObject({ compact: 2, primary: 1 });

      const byStatus = logger.page({ limit: 10, offset: 0, search: "needle", status: "error" });
      expect(byStatus.logs).toHaveLength(1);
      expect(byStatus.status_counts).toMatchObject({ normal: 2, error: 1 });

      const byHost = logger.page({ limit: 10, offset: 0, search: "needle", host: "compact.example" });
      expect(byHost.logs).toHaveLength(2);
      expect(byHost.host_counts.map((entry) => entry.host).sort())
        .toEqual(["compact.example", "primary.example"]);
    } finally {
      logger.close();
    }
  });

  it("reads rows without the facet counts when only the logs are needed", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-logger-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "compactgate-logs.sqlite");
    const logger = new RequestLogger(10, databasePath);

    try {
      for (let index = 1; index <= 3; index += 1) {
        logger.add(logEntry(index));
      }

      // The health probe and the per-compaction protocol lookup call this on every
      // request, so it must not pay for the five sidebar count queries `page()`
      // runs. Counting prepares is what distinguishes the two paths: reading
      // `page().logs` would still issue them and quietly pass a rows-only check.
      const database = (logger as unknown as { db: { prepare: (sql: string) => unknown } }).db;
      const originalPrepare = database.prepare.bind(database);
      let prepareCount = 0;
      database.prepare = (sql: string) => {
        prepareCount += 1;
        return originalPrepare(sql);
      };

      const rows = logger.recentLogs({ route: "compact", limit: 2 });
      const rowsOnlyPrepares = prepareCount;
      prepareCount = 0;
      const page = logger.page({ route: "compact", limit: 2, offset: 0 });
      const fullPagePrepares = prepareCount;
      database.prepare = originalPrepare;

      expect(rows).toHaveLength(2);
      expect(rows.map((entry) => entry.source_model)).toEqual(page.logs.map((entry) => entry.source_model));
      expect(rowsOnlyPrepares).toBe(1);
      expect(fullPagePrepares).toBeGreaterThan(rowsOnlyPrepares);
    } finally {
      logger.close();
    }
  });
});

function databaseFootprintBytes(databasePath: string): number {
  return [
    databasePath,
    `${databasePath}-wal`,
    `${databasePath}-shm`
  ].reduce((total, filePath) => {
    return total + (existsSync(filePath) ? statSync(filePath).size : 0);
  }, 0);
}
