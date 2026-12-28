import type { IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSearchRecoveryLog } from "../src/shared/types.js";
import type { DebugCaptureWriter } from "../src/server/debug-capture.js";
import { RequestLogger } from "../src/server/logger.js";
import { rowToLogEntry } from "../src/server/logger-helpers.js";
import {
  createOpenAiProxyTransactionState,
  finalizeFromTransaction
} from "../src/server/openai-proxy-transaction.js";
import { StudioEventBroadcaster } from "../src/server/studio-events.js";
import { seedLegacyLogDatabase } from "./helpers/server-test-logs.js";

const cleanup: Array<() => Promise<void>> = [];
const recovered: WebSearchRecoveryLog = {
  reason: "unsupported", native_status: 400, providers: ["mysearch", "tavily"],
  searches: 1, model_rounds: 2, outcome: "success"
};

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("web search recovery logs", () => {
  it.each(["primary", "claude"] as const)("migrates and persists %s recovery without classifying success as an error", async route => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-search-log-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "logs.sqlite");
    seedLegacyLogDatabase(databasePath);
    let logger = new RequestLogger(10, databasePath);
    const studioEvents = new StudioEventBroadcaster();
    const broadcast = vi.spyOn(studioEvents, "broadcastLog");
    try {
      expect(logger.recent()[0].web_search_recovery).toBeNull();
      const transaction = createOpenAiProxyTransactionState();
      Object.assign(transaction, {
        status: 200, upstreamStatus: 200, streamOutcome: "success", webSearchRecovery: recovered
      });
      await finalizeFromTransaction(transaction, {
        logger, studioEvents, route,
        captureWriter: { isEnabled: () => false } as unknown as DebugCaptureWriter,
        req: { method: "POST", headers: {} } as IncomingMessage,
        url: new URL(route === "claude" ? "http://synthetic.test/anthropic/v1/messages" : "http://synthetic.test/v1/responses"),
        upstream: new URL("http://upstream.test/v1/responses"),
        startedAt: performance.now(), startedAtIso: new Date().toISOString(),
        requestId: "search-recovered", keyName: null, persistBody: false
      });
      expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
        web_search_recovery: recovered, error_summary: null, status: 200
      }), "insert", undefined);
      expect(logger.getPersistenceHealth().persist_error_count).toBe(0);
      logger.close();
      logger = new RequestLogger(10, databasePath);
      expect(logger.getByRequestId("search-recovered")).toMatchObject({
        status: "found", entry: { route, web_search_recovery: recovered, error_summary: null }
      });
      const page = logger.page({ limit: 10, offset: 0, status: "normal" });
      expect(page.logs[0].web_search_recovery).toEqual(recovered);
      expect(page.status_counts).toEqual({ all: 2, normal: 2, error: 0 });
    } finally {
      logger.close();
      studioEvents.close();
    }
  });

  it("rolls back the entire log insertion when recovery metadata cannot be saved", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-search-log-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "logs.sqlite");
    seedLegacyLogDatabase(databasePath);
    const logger = new RequestLogger(10, databasePath);
    const db = new DatabaseSync(databasePath);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      db.exec(`CREATE TRIGGER reject_search_log BEFORE UPDATE OF web_search_recovery ON request_logs
        BEGIN SELECT RAISE(ABORT, 'synthetic metadata failure'); END;`);
      expect(logger.add({ ...logger.recent()[0], request_id: "failed-insert", web_search_recovery: recovered })).toBeUndefined();
      expect(logger.getPersistenceHealth()).toMatchObject({ persist_error_count: 1 });
      expect(logger.getByRequestId("failed-insert")).toEqual({ status: "not_found" });
      expect(logger.page({ limit: 10, offset: 0 }).status_counts).toEqual({ all: 1, normal: 1, error: 0 });
      expect(stderr).toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      db.close();
      logger.close();
    }
  });

  it.each([
    null, "not-json", "null", "[]", "{}",
    JSON.stringify({ ...recovered, reason: "unknown" }),
    JSON.stringify({ ...recovered, native_status: 99 }),
    JSON.stringify({ ...recovered, native_status: "400" }),
    JSON.stringify({ ...recovered, providers: ["unknown"] }),
    JSON.stringify({ ...recovered, providers: "mysearch" }),
    JSON.stringify({ ...recovered, searches: -1 }),
    JSON.stringify({ ...recovered, model_rounds: 1.5 }),
    JSON.stringify({ ...recovered, outcome: "unknown" }),
    JSON.stringify({ ...recovered, reason: "native_error", native_error: 5 }),
    JSON.stringify({ ...recovered, reason: "native_error", native_error: "" }),
    JSON.stringify({ ...recovered, reason: "native_error", native_error: "x".repeat(241) })
  ])("reads legacy or malformed recovery metadata as null (%s)", stored => {
    expect(rowToLogEntry({ web_search_recovery: stored }).web_search_recovery).toBeNull();
  });

  it.each([
    recovered,
    { ...recovered, reason: "remembered", native_status: null, providers: [], searches: 0, model_rounds: 0, outcome: "running" },
    { ...recovered, reason: "wire_format", native_status: null, outcome: "failed" },
    { ...recovered, reason: "native_error", native_status: 502, native_error: "Upstream returned HTTP 502: synthetic failure" },
    { ...recovered, reason: "always", native_status: null, providers: [], searches: 0, model_rounds: 0, outcome: "running" },
    { ...recovered, native_status: 200 }
  ])("preserves recovery facts without changing the underlying error ($reason/$outcome)", metadata => {
    const error_summary = metadata.outcome === "failed" ? "original upstream error" : null;
    const row = rowToLogEntry({ web_search_recovery: JSON.stringify(metadata), error_summary });
    expect(row.web_search_recovery).toEqual(metadata);
    expect(row.error_summary).toBe(error_summary);
  });
});
