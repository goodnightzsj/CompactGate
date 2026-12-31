import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestLogger } from "../src/server/logger.js";
import { readLogPage } from "../src/server/logger-page.js";
import { startApp } from "./helpers/server-test-utils.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const clean of cleanup.splice(0).reverse()) await clean();
});
async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-log-page-reader-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const databasePath = path.join(dir, "logs.sqlite");
  const logger = new RequestLogger(10, databasePath, { maxDatabaseBytes: 0 });
  cleanup.push(() => logger.close());
  const writer = new DatabaseSync(databasePath);
  cleanup.push(() => writer.close());
  writer.exec(`WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < 100)
    INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id)
    SELECT '2026-11-18T00:00:00.000Z', CASE WHEN n % 10 = 0 THEN 'compact' ELSE 'primary' END,
      'POST', '/v1/responses', CASE WHEN n % 2 = 0 THEN 500 ELSE 200 END, 1, 'fixture.invalid', CAST(n AS TEXT) FROM rows`);
  return { logger, writer, databasePath };
}

describe("log page reader", () => {
  it("shares search work without changing cross-filter exclusions, literal search or legacy routes", async () => {
    const { writer } = await fixture();
    writer.prepare(`INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, request_summary)
      VALUES ('2026-11-18T00:00:00.000Z', ?, 'POST', '/v1/responses', 200, 1, 'B.invalid', ?, ?)`)
      .run("legacy-route", "legacy", "literal %_\\ text");
    writer.prepare(`INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id)
      VALUES ('2026-11-18T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 1, 'B.invalid', 'other')`).run();
    const page = readLogPage(writer, { limit: 5, offset: 0, search: "responses", route: "primary", status: "normal", host: "fixture.invalid" });
    expect(page).toMatchObject({ total: 50, all_total: 102,
      counts: { all: 50, primary: 50, compact: 0, claude: 0 },
      status_counts: { all: 90, normal: 50, error: 40 },
      host_counts: [{ host: "fixture.invalid", total: 50, primary: 50 }, { host: "B.invalid", total: 1, primary: 1 }] });
    const literal = readLogPage(writer, { limit: 5, offset: 0, search: "%_\\" });
    expect(literal.logs.map(log => log.request_id)).toEqual(["legacy"]);
    expect(literal).toMatchObject({ total: 1, counts: { all: 1, primary: 1 }, host_counts: [{ host: "B.invalid", total: 1, primary: 0 }] });
    const drilldown = readLogPage(writer, { limit: 5, offset: 0, search: "responses", route: "primary", drilldown: {
      from: "2026-11-18T00:00:00.000Z", to: "2026-11-19T00:00:00.000Z", model: null
    } });
    expect(drilldown.total).toBe(91);
  });
  it("counts effective response models per facet without letting the model filter hide other models", async () => {
    const { writer } = await fixture();
    writer.exec("DELETE FROM request_logs;");
    writer.exec(`
      INSERT INTO request_logs(time, route, method, path, status, duration_ms, upstream_host, request_id, response_model, response_model_source, target_model, error_summary)
      VALUES ('2026-11-18T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 10, 'a.example', 'mf-a-1', 'alpha', 'upstream', NULL, NULL),
             ('2026-11-18T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 20, 'a.example', 'mf-a-2', 'alpha', 'upstream', NULL, NULL),
             ('2026-11-18T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 200, 40, 'a.example', 'mf-fallback', NULL, 'target_fallback', 'alpha', NULL),
             ('2026-11-18T00:00:00.000Z', 'claude', 'POST', '/v1/messages', 502, 30, 'b.example', 'mf-b-1', 'beta', 'upstream', NULL, 'upstream down'),
             ('2026-11-18T00:00:00.000Z', 'claude', 'POST', '/v1/messages', 200, 30, 'b.example', 'mf-b-2', 'beta', 'upstream', NULL, NULL),
             ('2026-11-18T00:00:00.000Z', 'claude', 'POST', '/v1/messages', 503, 30, 'b.example', 'mf-b-3', 'beta', 'upstream', NULL, 'overloaded'),
             ('2026-11-18T00:00:00.000Z', 'primary', 'POST', '/v1/responses', 500, 50, 'a.example', 'mf-unknown', NULL, 'unavailable', NULL, 'boom')
    `);
    const all = [{ model: "alpha", total: 3 }, { model: "beta", total: 3 }, { model: null, total: 1 }];
    expect(readLogPage(writer, { limit: 10, offset: 0 }).model_counts).toEqual(all);
    expect(readLogPage(writer, { limit: 10, offset: 0, route: "primary" }).model_counts).toEqual([
      { model: "alpha", total: 3 },
      { model: null, total: 1 }
    ]);
    expect(readLogPage(writer, { limit: 10, offset: 0, status: "error" }).model_counts).toEqual([
      { model: "beta", total: 2 },
      { model: null, total: 1 }
    ]);
    expect(readLogPage(writer, { limit: 10, offset: 0, host: "b.example" }).model_counts).toEqual([
      { model: "beta", total: 3 }
    ]);

    const filtered = readLogPage(writer, { limit: 10, offset: 0, responseModel: "beta" });
    expect(filtered.total).toBe(3);
    expect(filtered.model_counts).toEqual(all);
    const unknown = readLogPage(writer, { limit: 10, offset: 0, responseModel: null });
    expect(unknown.total).toBe(1);
    expect(unknown.model_counts).toEqual(all);
    const searched = readLogPage(writer, { limit: 10, offset: 0, search: "upstream down" });
    expect(searched.total).toBe(1);
    expect(searched.model_counts).toEqual([{ model: "beta", total: 1 }]);
    const slow = readLogPage(writer, { limit: 10, offset: 0, minDurationMs: 35, maxDurationMs: 45 });
    expect(slow.total).toBe(1);
    expect(slow.model_counts).toEqual([{ model: "alpha", total: 1 }]);

    const drilldown = readLogPage(writer, { limit: 10, offset: 0, drilldown: {
      from: "2026-11-18T00:00:00.000Z", to: "2026-11-19T00:00:00.000Z", model: "alpha"
    } });
    expect(drilldown.total).toBe(3);
    expect(drilldown.model_counts).toEqual(all);
    const drilldownUnknown = readLogPage(writer, { limit: 10, offset: 0, drilldown: {
      from: "2026-11-18T00:00:00.000Z", to: "2026-11-19T00:00:00.000Z", model: null
    } });
    expect(drilldownUnknown.total).toBe(1);
    expect(drilldownUnknown.model_counts).toEqual(all);
  });

  it("reads the unfiltered page facets and model counts in one statement", async () => {
    const { writer } = await fixture();
    const prepare = DatabaseSync.prototype.prepare;
    const statements: string[] = [];
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      statements.push(sql);
      return prepare.call(this, sql);
    });
    const page = readLogPage(writer, { limit: 5, offset: 0 });
    expect(page).toMatchObject({
      total: 100,
      all_total: 100,
      counts: { all: 100, primary: 90, compact: 10, claude: 0 },
      status_counts: { all: 100, normal: 50, error: 50 },
      host_counts: [{ host: "fixture.invalid", total: 100, primary: 90, compact: 10, claude: 0 }],
      model_counts: [{ model: null, total: 100 }]
    });
    expect(statements).toHaveLength(3);
  });

  it("shares the filtered facet scan when no model filter is active", async () => {
    const { writer } = await fixture();
    const prepare = DatabaseSync.prototype.prepare;
    const statements: string[] = [];
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      statements.push(sql);
      return prepare.call(this, sql);
    });
    readLogPage(writer, { limit: 5, offset: 0, search: "responses" });
    expect(statements.some(sql => sql.includes("model_matching"))).toBe(false);
    expect(statements.some(sql => sql.includes("effective_model") && sql.includes("FROM matching"))).toBe(true);
    statements.length = 0;
    readLogPage(writer, { limit: 5, offset: 0, responseModel: null });
    expect(statements.some(sql => sql.includes("model_matching"))).toBe(true);
  });

  it.each(["search=fixture", "host=fixture.invalid", "status=error", "status=normal"])("serves %s without scanning logs on the HTTP thread", async query => {
    const app = await startApp();
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql) {
      if (sql.includes("FROM request_logs")) throw new Error("Log scan executed on the main thread");
      return prepare.call(this, sql);
    });
    const response = await fetch(`${app.url}/api/logs/recent?${query}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ logs: [], total: 0, all_total: 0 });
  });

  it.each([
    { host: "fixture.invalid" }, { status: "error" as const }, { status: "normal" as const },
    { host: "fixture.invalid", status: "error" as const, route: "compact" as const }
  ])("preserves the complete page contract for %j", async filters => {
    const { logger, writer } = await fixture();
    const options = { ...filters, limit: 3, offset: 2 };
    expect(await logger.pageAsync(options)).toEqual(logger.page(options));
    writer.exec("DELETE FROM request_logs WHERE id > 50");
    expect(await logger.pageAsync(options)).toEqual(logger.page(options));
  });

  it("serves key_name filters through the read worker with the same contract", async () => {
    const { logger, writer } = await fixture();
    writer.exec("UPDATE request_logs SET key_name = 'primary-a' WHERE id <= 30");
    const options = { keyName: "primary-a", limit: 4, offset: 0 };
    const page = await logger.pageAsync(options);
    expect(page).toEqual(logger.page(options));
    expect(page.total).toBe(30);
    expect(page.counts).toEqual({ all: 30, primary: 27, compact: 3, claude: 0 });
    const unlabeled = await logger.pageAsync({ keyName: null, limit: 4, offset: 0 });
    expect(unlabeled.total).toBe(70);
    expect(unlabeled.logs.every((entry) => entry.key_name === null)).toBe(true);
  });

  it("serves min_duration_ms filters through the read worker with the same contract", async () => {
    const { logger, writer } = await fixture();
    writer.exec("UPDATE request_logs SET duration_ms = 5000 WHERE id <= 20");
    const options = { minDurationMs: 1000, limit: 5, offset: 0 };
    const page = await logger.pageAsync(options);
    expect(page).toEqual(logger.page(options));
    expect(page.total).toBe(20);
    expect(page.logs.every((entry) => entry.duration_ms >= 1000)).toBe(true);
    const all = await logger.pageAsync({ minDurationMs: 1, limit: 5, offset: 0 });
    expect(all.total).toBe(100);
  });

  it("serves max_duration_ms filters and duration ranges through the read worker", async () => {
    const { logger, writer } = await fixture();
    writer.exec("UPDATE request_logs SET duration_ms = CASE WHEN id <= 20 THEN 5000 WHEN id <= 40 THEN 1000 ELSE 500 END");
    const options = { maxDurationMs: 1000, limit: 5, offset: 0 };
    const page = await logger.pageAsync(options);
    expect(page).toEqual(logger.page(options));
    expect(page.total).toBe(60);
    expect(page.logs.every((entry) => entry.duration_ms < 1000)).toBe(true);
    expect(page.counts).toEqual({ all: 60, primary: 54, compact: 6, claude: 0 });
    const bounded = { minDurationMs: 1000, maxDurationMs: 5000, limit: 5, offset: 0 };
    const rangePage = await logger.pageAsync(bounded);
    expect(rangePage).toEqual(logger.page(bounded));
    expect(rangePage.total).toBe(20);
    expect(rangePage.logs.every((entry) => entry.duration_ms >= 1000 && entry.duration_ms < 5000)).toBe(true);
    expect((await logger.pageAsync({ maxDurationMs: 501, limit: 5, offset: 0 })).total).toBe(60);
  });

  it("serves first-token latency filters through the read worker, excluding rows without a sample", async () => {
    const { logger, writer } = await fixture();
    writer.exec("UPDATE request_logs SET first_token_ms = CASE WHEN id <= 20 THEN 5000 WHEN id <= 40 THEN 1000 WHEN id <= 60 THEN 200 ELSE NULL END");
    const slowStart = { minFirstTokenMs: 1000, limit: 5, offset: 0 };
    const slow = await logger.pageAsync(slowStart);
    expect(slow).toEqual(logger.page(slowStart));
    expect(slow.total).toBe(40);
    expect(slow.logs.every((entry) => entry.first_token_ms !== null && entry.first_token_ms >= 1000)).toBe(true);
    expect(slow.counts).toEqual({ all: 40, primary: 36, compact: 4, claude: 0 });
    const fastStart = { maxFirstTokenMs: 1000, limit: 5, offset: 0 };
    const fast = await logger.pageAsync(fastStart);
    expect(fast).toEqual(logger.page(fastStart));
    expect(fast.total).toBe(20);
    expect(fast.logs.every((entry) => entry.first_token_ms !== null && entry.first_token_ms < 1000)).toBe(true);
    const bounded = { minFirstTokenMs: 1000, maxFirstTokenMs: 5000, limit: 5, offset: 0 };
    const rangePage = await logger.pageAsync(bounded);
    expect(rangePage).toEqual(logger.page(bounded));
    expect(rangePage.total).toBe(20);
    expect(rangePage.logs.every((entry) => entry.first_token_ms !== null && entry.first_token_ms >= 1000 && entry.first_token_ms < 5000)).toBe(true);
    const combined = { minDurationMs: 1, maxFirstTokenMs: 500, limit: 5, offset: 0 };
    const combinedPage = await logger.pageAsync(combined);
    expect(combinedPage).toEqual(logger.page(combined));
    expect(combinedPage.total).toBe(20);
  });

  it("serves post-first-token latency filters through the read worker, excluding rows without a valid tail", async () => {
    const { logger, writer } = await fixture();
    writer.exec(`
      UPDATE request_logs SET duration_ms = 5000, first_token_ms = 1000 WHERE id <= 20;
      UPDATE request_logs SET duration_ms = 1200, first_token_ms = 400 WHERE id > 20 AND id <= 40;
      UPDATE request_logs SET duration_ms = 500, first_token_ms = NULL WHERE id > 40 AND id <= 50;
      UPDATE request_logs SET duration_ms = 100, first_token_ms = 300 WHERE id > 50;
    `);
    const slowTail = { minPostFirstTokenMs: 1000, limit: 5, offset: 0 };
    const slow = await logger.pageAsync(slowTail);
    expect(slow).toEqual(logger.page(slowTail));
    expect(slow.total).toBe(20);
    expect(slow.logs.every((entry) => entry.first_token_ms !== null && entry.duration_ms - entry.first_token_ms >= 1000)).toBe(true);
    expect(slow.counts).toEqual({ all: 20, primary: 18, compact: 2, claude: 0 });
    const fastTail = { maxPostFirstTokenMs: 1000, limit: 5, offset: 0 };
    const fast = await logger.pageAsync(fastTail);
    expect(fast).toEqual(logger.page(fastTail));
    expect(fast.total).toBe(20);
    expect(fast.logs.every((entry) => entry.first_token_ms !== null && entry.duration_ms - entry.first_token_ms < 1000)).toBe(true);
    const bounded = { minPostFirstTokenMs: 1000, maxPostFirstTokenMs: 5000, limit: 5, offset: 0 };
    const rangePage = await logger.pageAsync(bounded);
    expect(rangePage).toEqual(logger.page(bounded));
    expect(rangePage.total).toBe(20);
    // The upper bound is exclusive: a tail equal to it does not match.
    const strictBound = { maxPostFirstTokenMs: 800, limit: 5, offset: 0 };
    expect((await logger.pageAsync(strictBound)).total).toBe(0);
    const inclusiveFloor = { minPostFirstTokenMs: 800, limit: 5, offset: 0 };
    const floorPage = await logger.pageAsync(inclusiveFloor);
    expect(floorPage).toEqual(logger.page(inclusiveFloor));
    expect(floorPage.total).toBe(40);
    const combined = { minDurationMs: 2000, maxPostFirstTokenMs: 5000, limit: 5, offset: 0 };
    const combinedPage = await logger.pageAsync(combined);
    expect(combinedPage).toEqual(logger.page(combined));
    expect(combinedPage.total).toBe(20);
  });

  it("serves generation speed filters through the read worker, excluding rows without a valid sample", async () => {
    const { logger, writer } = await fixture();
    writer.exec(`
      UPDATE request_logs SET generation_sample = '{"first_output_ms":10,"duration_ms":1000,"output_tokens":200}' WHERE id <= 20;
      UPDATE request_logs SET generation_sample = '{"first_output_ms":10,"duration_ms":1000,"output_tokens":100}' WHERE id > 20 AND id <= 40;
      UPDATE request_logs SET generation_sample = '{"first_output_ms":10,"duration_ms":1000,"output_tokens":50}' WHERE id > 40 AND id <= 50;
      UPDATE request_logs SET generation_sample = '{"first_output_ms":10,"duration_ms":1000,"output_tokens":20}' WHERE id > 50 AND id <= 55;
      UPDATE request_logs SET generation_sample = 'not json' WHERE id > 55 AND id <= 60;
      UPDATE request_logs SET generation_sample = '{"first_output_ms":0,"duration_ms":50,"output_tokens":100}' WHERE id > 60 AND id <= 70;
    `);
    // Valid samples: 200 tok/s (20 rows), 100 (20), 50 (10), 20 (5); malformed
    // JSON, below-100ms samples and NULL never match a speed threshold.
    const fast = { minGenerationTps: 100, limit: 5, offset: 0 };
    const fastPage = await logger.pageAsync(fast);
    expect(fastPage).toEqual(logger.page(fast));
    expect(fastPage.total).toBe(40);
    expect(fastPage.counts).toEqual({ all: 40, primary: 36, compact: 4, claude: 0 });
    expect(fastPage.status_counts).toEqual({ all: 40, normal: 20, error: 20 });
    const slow = { maxGenerationTps: 100, limit: 5, offset: 0 };
    const slowPage = await logger.pageAsync(slow);
    expect(slowPage).toEqual(logger.page(slow));
    expect(slowPage.total).toBe(15);
    // The upper bound is exclusive: exactly 100 tok/s stays out of the slower set.
    const bounded = { minGenerationTps: 100, maxGenerationTps: 200, limit: 5, offset: 0 };
    const boundedPage = await logger.pageAsync(bounded);
    expect(boundedPage).toEqual(logger.page(bounded));
    expect(boundedPage.total).toBe(20);
    expect((await logger.pageAsync({ minGenerationTps: 201, limit: 5, offset: 0 })).total).toBe(0);
    expect((await logger.pageAsync({ minGenerationTps: 20, maxGenerationTps: 50, limit: 5, offset: 0 })).total).toBe(5);
    const errors = { minGenerationTps: 200, status: "error" as const, limit: 5, offset: 0 };
    const errorPage = await logger.pageAsync(errors);
    expect(errorPage).toEqual(logger.page(errors));
    expect(errorPage.total).toBe(10);
  });

  it("serves outcome filters through the read worker, including unrecorded rows", async () => {
    const { logger, writer } = await fixture();
    writer.exec(`
      UPDATE request_logs SET stream_outcome = 'timeout' WHERE id <= 10;
      UPDATE request_logs SET stream_outcome = 'success' WHERE id > 10 AND id <= 40;
      UPDATE request_logs SET stream_outcome = NULL WHERE id > 40;
    `);
    const timedOut = { outcome: "timeout" as const, limit: 5, offset: 0 };
    const page = await logger.pageAsync(timedOut);
    expect(page).toEqual(logger.page(timedOut));
    expect(page.total).toBe(10);
    expect(page.logs.every((entry) => entry.stream_outcome === "timeout")).toBe(true);
    const unrecorded = await logger.pageAsync({ outcome: null, limit: 5, offset: 0 });
    expect(unrecorded.total).toBe(60);
    expect(unrecorded.logs.every((entry) => entry.stream_outcome === null)).toBe(true);
    const combined = await logger.pageAsync({ outcome: "success", status: "normal", limit: 5, offset: 0 });
    expect(combined.total).toBe(15);
    expect(combined.logs.every((entry) => entry.stream_outcome === "success" && entry.status === 200)).toBe(true);
  });

  it("serves endpoint and status code filters through the read worker", async () => {
    const { logger, writer } = await fixture();
    writer.exec(`
      UPDATE request_logs SET path = '/v1/messages' WHERE id <= 10;
      UPDATE request_logs SET path = '/v1/responses?trace=1' WHERE id > 10 AND id <= 20;
      UPDATE request_logs SET path = '', endpoint = 'responses' WHERE id > 20 AND id <= 30;
    `);
    const messages = { endpoint: "/v1/messages", limit: 5, offset: 0 };
    const page = await logger.pageAsync(messages);
    expect(page).toEqual(logger.page(messages));
    expect(page.total).toBe(10);
    expect(page.status_counts).toEqual({ all: 10, normal: 5, error: 5 });
    expect(page.logs.every((entry) => entry.endpoint === "/v1/messages")).toBe(true);
    // The query string is not part of the display endpoint shared with stats.
    const queried = await logger.pageAsync({ endpoint: "/v1/responses", limit: 5, offset: 0 });
    expect(queried.total).toBe(80);
    expect(queried.logs.every((entry) => entry.endpoint === "/v1/responses")).toBe(true);
    // Legacy rows without a path fall back to the stored endpoint column.
    const legacy = await logger.pageAsync({ endpoint: "responses", limit: 5, offset: 0 });
    expect(legacy.total).toBe(10);
    expect(legacy.logs.every((entry) => entry.endpoint === "responses")).toBe(true);
    const failed = { statusCode: 500, limit: 5, offset: 0 };
    const statusPage = await logger.pageAsync(failed);
    expect(statusPage).toEqual(logger.page(failed));
    expect(statusPage.total).toBe(50);
    expect(statusPage.logs.every((entry) => entry.status === 500)).toBe(true);
    const combined = await logger.pageAsync({ endpoint: "/v1/responses", statusCode: 500, limit: 5, offset: 0 });
    expect(combined.total).toBe(40);
    expect(combined.logs.every((entry) => entry.endpoint === "/v1/responses" && entry.status === 500)).toBe(true);
  });

  it("serves error summary filters through the read worker with trimmed matching", async () => {
    const { logger, writer } = await fixture();
    writer.exec(`
      UPDATE request_logs SET error_summary = 'upstream down' WHERE id <= 10;
      UPDATE request_logs SET error_summary = '  upstream down  ' WHERE id > 10 AND id <= 20;
      UPDATE request_logs SET error_summary = 'boom' WHERE id > 20 AND id <= 30;
      UPDATE request_logs SET error_summary = '   ' WHERE id > 30 AND id <= 40;
    `);
    const down = { errorSummary: "upstream down", limit: 5, offset: 0 };
    const page = await logger.pageAsync(down);
    expect(page).toEqual(logger.page(down));
    expect(page.total).toBe(20);
    expect(page.logs.every((entry) => entry.error_summary?.trim() === "upstream down")).toBe(true);
    const boom = await logger.pageAsync({ errorSummary: "boom", limit: 5, offset: 0 });
    expect(boom.total).toBe(10);
    const combined = await logger.pageAsync({ errorSummary: "upstream down", statusCode: 500, limit: 5, offset: 0 });
    expect(combined.total).toBe(10);
    expect(combined.logs.every((entry) => entry.error_summary?.trim() === "upstream down" && entry.status === 500)).toBe(true);
  });

  it("serves search recovery filters through the read worker, ignoring malformed or unknown records", async () => {
    const { logger, writer } = await fixture();
    writer.exec(`
      UPDATE request_logs SET web_search_recovery = '{"reason":"unsupported","native_status":400,"providers":["mysearch"],"searches":1,"model_rounds":2,"outcome":"success"}' WHERE id <= 20;
      UPDATE request_logs SET web_search_recovery = '{"reason":"native_error","native_status":502,"native_error":"boom","providers":[],"searches":0,"model_rounds":1,"outcome":"failed"}' WHERE id > 20 AND id <= 40;
      UPDATE request_logs SET web_search_recovery = '{"reason":"always","native_status":null,"providers":[],"searches":0,"model_rounds":0,"outcome":"running"}' WHERE id > 40 AND id <= 50;
      UPDATE request_logs SET web_search_recovery = 'not json' WHERE id > 50 AND id <= 60;
      UPDATE request_logs SET web_search_recovery = '{"reason":"weird","outcome":"success"}' WHERE id > 60 AND id <= 70;
      UPDATE request_logs SET web_search_recovery = '{"reason":"always","outcome":"weird"}' WHERE id > 70 AND id <= 75;
    `);
    const expected = [
      ["any", 50], ["success", 20], ["failed", 20], ["unsupported", 20],
      ["native_error", 20], ["always", 10], ["remembered", 0], ["wire_format", 0]
    ] as const;
    for (const [searchRecovery, total] of expected) {
      const options = { searchRecovery, limit: 5, offset: 0 };
      const page = await logger.pageAsync(options);
      expect(page).toEqual(logger.page(options));
      expect(page.total, searchRecovery).toBe(total);
    }
    const failed = { searchRecovery: "failed" as const, statusCode: 500, limit: 5, offset: 0 };
    const failedPage = await logger.pageAsync(failed);
    expect(failedPage).toEqual(logger.page(failed));
    expect(failedPage.total).toBe(10);
    expect(failedPage.logs.every((entry) => entry.web_search_recovery?.reason === "native_error" && entry.status === 500)).toBe(true);
  });

  it("retains paging, facet exclusions and committed updates", async () => {
    const { logger, writer } = await fixture();
    const page = await logger.pageAsync({ limit: 10, offset: 0, search: "fixture", route: "compact" });
    expect(page).toMatchObject({ total: 10, all_total: 100, has_more: false,
      counts: { all: 100, primary: 90, compact: 10, claude: 0 },
      status_counts: { all: 10, error: 10, normal: 0 },
      host_counts: [{ host: "fixture.invalid", total: 10, compact: 10 }] });
    expect(page.logs[0].request_id).toBe("100");
    writer.exec("DELETE FROM request_logs WHERE id > 50");
    const updated = await logger.pageAsync({ limit: 2, offset: 2, search: "fixture", route: "compact" });
    expect(updated).toMatchObject({ total: 5, all_total: 50, has_more: true });
    expect(updated.logs.map(row => row.request_id)).toEqual(["30", "20"]);
  });

  it("does not add a fixed pending-request rejection limit to searches", async () => {
    const { logger } = await fixture();
    const pages = await Promise.all(Array.from({ length: 20 }, () => logger.pageAsync({
      limit: 10, offset: 0, search: "fixture"
    })));
    expect(pages.every(page => page.total === 100)).toBe(true);
  });

  it.each([false, true])("waits for actual search reads before maintenance (active cancelled=%s)", async cancelledActive => {
    const { logger, writer } = await fixture();
    writer.exec("UPDATE request_logs SET incoming_request_body = 'fixture body', body_status = 'present'");
    const activeController = new AbortController();
    const active = logger.pageAsync({ limit: 10, offset: 0, search: "fixture" }, activeController.signal);
    const checked = cancelledActive ? expect(active).rejects.toMatchObject({ name: "AbortError" }) : active;
    const controller = new AbortController();
    const queued = logger.pageAsync({ limit: 10, offset: 0, search: "fixture" }, controller.signal);
    const cancelled = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    if (cancelledActive) activeController.abort();
    const purged = logger.purgeStoredBodies();
    expect(writer.prepare("SELECT incoming_request_body AS body FROM request_logs WHERE id = 1").get()?.body).toBe("fixture body");
    await checked;
    await cancelled;
    await expect(Promise.resolve(purged)).resolves.toMatchObject({ rows_cleared: 100, row_count_after: 100 });
  });

  it("holds one page snapshot across concurrent writes", async () => {
    const { databasePath, writer } = await fixture();
    const reader = new DatabaseSync(databasePath, { readOnly: true });
    cleanup.push(() => reader.close());
    const prepare = reader.prepare.bind(reader);
    let changed = false;
    vi.spyOn(reader, "prepare").mockImplementation(sql => {
      if (sql.includes("SUM(count)") && !changed) {
        changed = true;
        writer.exec("DELETE FROM request_logs");
      }
      return prepare(sql);
    });
    const page = readLogPage(reader, { limit: 10, offset: 0, search: "fixture" });
    expect(changed).toBe(true);
    expect(page).toMatchObject({ total: 100, all_total: 100, latest_sequence: 100 });
    expect(page.logs).toHaveLength(10);
    expect(page.counts.all).toBe(100);
    expect(readLogPage(reader, { limit: 10, offset: 0, search: "fixture" }).total).toBe(0);
  });

  it("recovers from SQL failure and rejects pending pages on close", async () => {
    const { logger, writer } = await fixture();
    await logger.pageAsync({ limit: 10, offset: 0, search: "fixture" });
    writer.exec("ALTER TABLE request_logs RENAME TO unavailable_logs");
    await expect(logger.pageAsync({ limit: 10, offset: 0, search: "fixture" })).rejects.toThrow("no such table");
    writer.exec("ALTER TABLE unavailable_logs RENAME TO request_logs");
    expect((await logger.pageAsync({ limit: 10, offset: 0, search: "fixture" })).total).toBe(100);
    const pending = logger.pageAsync({ limit: 10, offset: 0, search: "fixture" });
    const rejected = expect(pending).rejects.toThrow("closed");
    await logger.close();
    await rejected;
    await expect(logger.pageAsync({ limit: 10, offset: 0 })).rejects.toThrow("closed");
  });
});
