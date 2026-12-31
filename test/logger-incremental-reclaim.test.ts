import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { RequestLogger } from "../src/server/logger.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function fixture(rows = 600, bodySize = 4096) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "compactgate-incremental-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "logs.sqlite");
  const logger = new RequestLogger(20, databasePath, { maxDatabaseBytes: Infinity, deferStoragePrune: true });
  cleanup.push(() => logger.close());
  const db = new DatabaseSync(databasePath);
  cleanup.push(() => db.close());
  const insert = db.prepare(`INSERT INTO request_logs
    (time, route, method, path, status, duration_ms, upstream_host, request_id,
     incoming_request_body, upstream_request_body, upstream_response_body, client_response_body,
     body_status, capture_path, capture_status, response_model_source)
    VALUES ('2026-12-08T00:00:00.000Z','primary','POST','/v1/responses',200,1,'fixture.invalid',
            ?,?,?,?,?,'present',?,'present','unavailable')`);
  db.exec("BEGIN");
  for (let i = 0; i < rows; i++) {
    const body = "x".repeat(bodySize);
    insert.run(`synthetic-${i}`, body, body, body, body, `synthetic-capture-${i}.json`);
  }
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  expect(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(2);
  return { logger, db, databasePath };
}

function metadata(db: DatabaseSync) {
  return db.prepare("SELECT id, request_id, capture_path, capture_status, response_model_source FROM request_logs ORDER BY id").all();
}

it("converts an existing NONE database once, preserving logs, facets and provider state", async () => {
  const { logger, db, databasePath } = await fixture(10);
  expect(logger.rememberProviderStateBinding(["synthetic-hash"], {
    stateDomainId: "synthetic-domain", profileId: "synthetic-profile", generation: 2
  })).toBe(true);
  await logger.close();
  db.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
  expect(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(0);
  const before = metadata(db);
  const bindings = db.prepare("SELECT * FROM provider_state_bindings").all();
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  for (let opening = 0; opening < 2; opening++) {
    const reopened = new RequestLogger(20, databasePath, { maxDatabaseBytes: Infinity, deferStoragePrune: true });
    const inspect = new DatabaseSync(databasePath);
    try {
      expect(inspect.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(2);
      expect(metadata(db)).toEqual(before);
      expect(db.prepare("SELECT * FROM provider_state_bindings").all()).toEqual(bindings);
      expect(reopened.page({ limit: 20, offset: 0 }).total).toBe(10);
      expect(db.prepare("SELECT SUM(count) AS n FROM request_log_facets").get()?.n).toBe(10);
      expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    } finally { inspect.close(); await reopened.close(); }
    expect(exec.mock.calls.filter(([sql]) => sql === "VACUUM;")).toHaveLength(1);
  }
});

it("fails a legacy conversion explicitly and closes its new connection without losing rows", async () => {
  const { logger, db, databasePath } = await fixture(10);
  await logger.close();
  db.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
  const before = metadata(db);
  const original = DatabaseSync.prototype.exec;
  const failure = new Error("synthetic conversion failure");
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (sql === "VACUUM;") throw failure;
    return original.call(this, sql);
  });
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  expect(() => new RequestLogger(20, databasePath)).toThrow(failure);
  expect(close).toHaveBeenCalledOnce();
  expect(metadata(db)).toEqual(before);
  expect(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(0);
});

it.each([512, 4000])("reclaims inline body holes without deleting metadata, body bytes=%s", async bodySize => {
  const rows = 600;
  const { logger, db, databasePath } = await fixture(rows, bodySize);
  const before = metadata(db);
  const referencePath = `${databasePath}.reference`;
  await copyFile(databasePath, referencePath);
  const reference = new DatabaseSync(referencePath);
  reference.exec(`UPDATE request_logs SET incoming_request_body=NULL, upstream_request_body=NULL,
    upstream_response_body=NULL, client_response_body=NULL, body_status='purged'; VACUUM;`);
  reference.close();
  // Incremental reclamation need not pack pages as tightly as a whole-file VACUUM.
  const cap = Math.ceil(statSync(referencePath).size * 1.25) + 32 * 1024;
  const done = new Promise<void>(resolve => logger.addEventListener("storage-pruned", () => resolve(), { once: true }));
  logger.configure({ keepRecent: 20, maxDatabaseBytes: cap });
  await done;
  expect(metadata(db)).toEqual(before);
  expect(db.prepare("SELECT COUNT(*) AS n FROM request_logs WHERE body_status = 'purged'").get()?.n).toBe(rows);
  expect(db.prepare("SELECT SUM(count) AS n FROM request_log_facets").get()?.n).toBe(rows);
  expect([databasePath, `${databasePath}-wal`, `${databasePath}-shm`]
    .reduce((sum, file) => sum + statSync(file).size, 0)).toBeLessThanOrEqual(cap);
  expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
}, 15_000);

it("rolls back a failed repack while keeping the committed purge and allowing a retry", async () => {
  const { logger, db } = await fixture();
  const before = metadata(db);
  db.exec(`CREATE TRIGGER fail_repack BEFORE INSERT ON request_logs WHEN NEW.body_status = 'purged'
    BEGIN SELECT RAISE(ABORT, 'synthetic repack failure'); END;`);
  const invalidated = vi.fn();
  logger.addEventListener("storage-pruned", invalidated);
  await expect(logger.purgeStoredBodies()).rejects.toThrow(/Cleared bodies from 600.*synthetic repack failure/);
  expect(metadata(db)).toEqual(before);
  expect(db.prepare("SELECT COUNT(incoming_request_body) AS n FROM request_logs").get()?.n).toBe(0);
  expect(db.prepare("SELECT SUM(count) AS n FROM request_log_facets").get()?.n).toBe(600);
  db.exec("DROP TRIGGER fail_repack");
  await expect(logger.purgeStoredBodies()).resolves.toMatchObject({ rows_cleared: 0, row_count_after: 600 });
  expect(metadata(db)).toEqual(before);
  expect(invalidated).toHaveBeenCalledOnce();
}, 15_000);

it("stops a manual purge between page batches on close and keeps observers on an open DB", async () => {
  const { logger, db } = await fixture();
  const before = metadata(db);
  const observed = vi.fn(() => expect(logger.page({ limit: 1, offset: 0 }).total).toBe(600));
  logger.addEventListener("storage-pruned", observed);
  const original = DatabaseSync.prototype.exec;
  let close: Promise<void> | undefined;
  let batches = 0;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    const result = original.call(this, sql);
    if (sql.startsWith("PRAGMA incremental_vacuum(")) {
      batches++;
      if (batches === 1) setImmediate(() => { close = logger.close(); });
    }
    return result;
  });
  await expect(logger.purgeStoredBodies()).rejects.toThrow(/Cleared bodies from 600.*closed/);
  expect(close).toBeDefined();
  await close;
  expect(batches).toBe(1);
  expect(observed).toHaveBeenCalledOnce();
  expect(metadata(db)).toEqual(before);
  expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  await expect(logger.purgeStoredBodies()).rejects.toThrow("closed");
}, 15_000);

it("coordinates repeated purges, automatic pruning, stats and state writes between batches", async () => {
  const { logger, db } = await fixture();
  const before = metadata(db);
  const first = logger.purgeStoredBodies();
  const entry = logger.page({ limit: 1, offset: 0 }).logs[0];
  const sequence = logger.add({ ...entry, request_id: "synthetic-new", incoming_request_body: "new body", body_status: "present" });
  expect(sequence).toBeGreaterThan(600);
  const second = logger.purgeStoredBodies();
  logger.configure({ keepRecent: 20, maxDatabaseBytes: 1024 * 1024 });
  const range = { from: "2026-12-08T00:00:00.000Z", to: "2026-12-09T00:00:00.000Z" };
  const stats = logger.statsAsync(range);
  expect(logger.rememberProviderStateBinding(["synthetic-during-purge"], {
    stateDomainId: "during-purge", profileId: "synthetic", generation: 7
  })).toBe(true);
  expect((await stats).summary.requests).toBe(601);
  expect(await first).toMatchObject({ rows_cleared: 600, row_count_after: 601 });
  expect(await second).toMatchObject({ rows_cleared: 1, row_count_after: 601 });
  expect(metadata(db).slice(0, 600)).toEqual(before);
  expect(logger.findProviderStateBinding(["synthetic-during-purge"])).toMatchObject({ generation: 7 });
  expect(db.prepare("SELECT SUM(count) AS n FROM request_log_facets").get()?.n).toBe(601);
  expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
  expect((await logger.statsAsync(range)).summary.requests).toBe(601);
}, 15_000);

it("notifies committed automatic purges before closing a DB whose next batch is waiting for stats", async () => {
  const { logger, db } = await fixture();
  const observed = vi.fn(() => expect(logger.page({ limit: 1, offset: 0 }).total).toBe(600));
  logger.addEventListener("storage-pruned", observed);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  logger.configure({ keepRecent: 20, maxDatabaseBytes: 1024 * 1024 });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(5);
  expect(db.prepare("SELECT COUNT(incoming_request_body) AS n FROM request_logs").get()?.n).toBe(0);
  const stats = expect(logger.statsAsync({ from: "2026-12-08T00:00:00.000Z", to: "2026-12-09T00:00:00.000Z" }))
    .rejects.toThrow("closed");
  // Queue the next maintenance step without letting the worker return its result.
  vi.advanceTimersByTime(5);
  const closed = logger.close();
  vi.useRealTimers();
  await Promise.all([closed, stats]);
  expect(observed).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT COUNT(*) AS n FROM request_logs").get()?.n).toBe(600);
}, 15_000);
