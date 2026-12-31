import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { LogAnalyticsSnapshot, LogStatsSnapshot, RequestLogPage } from "../shared/types.js";
import { readLogStats, readLogStatsOverview } from "./logger-analytics.js";
import { readLogPage } from "./logger-page.js";
import { LogReadCache, logReadCacheKey } from "./log-read-cache.js";
import type { LogReadRequest } from "./log-stats-reader.js";

const db = new DatabaseSync(workerData.databasePath, { readOnly: true });
// Stats and filtered page queries materialize CTEs and sort in temp tables;
// keeping temp storage in memory and a larger page cache avoids temp-file I/O
// and repeated page reads across the scans one snapshot runs (measured ~25%
// faster on a 100k-row range).
db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32768");
const cache = new LogReadCache(8);
const dataVersionStatement = db.prepare("PRAGMA data_version");

function readDataVersion(): number {
  const row = dataVersionStatement.get() as { data_version?: number | bigint } | undefined;
  return Number(row?.data_version ?? 0);
}

parentPort!.on("message", ({ id, ...request }: { id: number } & LogReadRequest) => {
  try {
    const dataVersion = readDataVersion();
    if (request.kind === "page") {
      const key = logReadCacheKey("page", request.options);
      let snapshot = cache.get<RequestLogPage>(key, dataVersion);
      if (snapshot === undefined) {
        snapshot = readLogPage(db, request.options);
        cache.set(key, dataVersion, snapshot);
      }
      parentPort!.postMessage({ id, snapshot });
      return;
    }

    // Overview's 1m/5m windows depend on the current clock, not just the rows,
    // so cache only the row aggregates and rebuild the overview for each read.
    const { includeOverview, ...coreOptions } = request.options;
    const key = logReadCacheKey("stats", coreOptions);
    let core = cache.get<LogAnalyticsSnapshot>(key, dataVersion);
    if (core === undefined) {
      core = readLogStats(db, coreOptions);
      cache.set(key, dataVersion, core);
    }
    const generatedAt = new Date().toISOString();
    // Usage snapshots echo only the cleaned range (from/to/calendar_tz and
    // scope); full snapshots preserve the caller options as before.
    const snapshot: LogAnalyticsSnapshot = includeOverview
      ? {
          ...(core as LogStatsSnapshot),
          generated_at: generatedAt,
          range: request.options,
          overview: readLogStatsOverview(db, request.options, generatedAt)
        }
      : request.options.view === "usage"
        ? { ...core, generated_at: generatedAt }
        : { ...core, generated_at: generatedAt, range: request.options };
    parentPort!.postMessage({ id, snapshot });
  } catch (error) {
    parentPort!.postMessage({
      id,
      error: {
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error)
      }
    });
  }
});
parentPort!.once("close", () => db.close());
