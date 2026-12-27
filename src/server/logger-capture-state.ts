import type { DatabaseSync } from "node:sqlite";
import type { RequestLogEntry } from "../shared/types.js";
import { RECENT_LOG_FIELDS } from "./logger-schema.js";
import { rowToLogEntry } from "./logger-helpers.js";

const CAPTURE_PURGE_CHUNK_SIZE = 400;

export interface CaptureStateLogStoreOptions {
  db: DatabaseSync;
  recordPersistenceFailure: (operation: string, error: unknown) => void;
}

/**
 * Owns the capture lifecycle columns on `request_logs`: startup reconciliation
 * of interrupted pending captures plus the pending -> present/none and purged
 * transitions. Extracted from RequestLogger so capture bookkeeping sits beside
 * the other focused log stores; persistence failures keep flowing through the
 * caller's recorder.
 */
export class CaptureStateLogStore {
  constructor(private readonly options: CaptureStateLogStoreOptions) {}

  reconcileInterruptedCaptures(): void {
    this.options.db
      .prepare(
        `
          UPDATE request_logs
          SET capture_path = NULL, capture_status = 'none'
          WHERE capture_status = 'pending'
        `
      )
      .run();
  }

  markCapturePurged(capturePath: string): RequestLogEntry[] {
    return this.markCapturesPurged([capturePath], 1);
  }

  /**
   * Batched on purpose. Doing this one path at a time meant a fresh `prepare` plus
   * a full-column `SELECT` plus another `prepare` and `UPDATE` per file, all
   * synchronous on the event loop — measured 489 ms for 5,000 rows, so lowering
   * `capture_dir_max_bytes` on a large directory froze proxying for seconds.
   * Batching only the SSE frames fixed half of that stall and left this half.
   *
   * `maxEntries` skips the expensive row read entirely when the caller is going to
   * discard the entries and broadcast one snapshot instead: those full-row SELECTs
   * previously ran and were thrown away in exactly the case that hurt most.
   */
  markCapturesPurged(capturePaths: string[], maxEntries: number): RequestLogEntry[] {
    if (capturePaths.length === 0) {
      return [];
    }

    const wantEntries = capturePaths.length <= maxEntries;
    const purged: RequestLogEntry[] = [];
    try {
      // Chunked under SQLite's bound-parameter ceiling, which a 20 GiB directory
      // purge would otherwise blow straight through.
      for (let offset = 0; offset < capturePaths.length; offset += CAPTURE_PURGE_CHUNK_SIZE) {
        const chunk = capturePaths.slice(offset, offset + CAPTURE_PURGE_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(",");
        const entries = wantEntries
          ? (
            this.options.db
              .prepare(
                `
                  SELECT ${RECENT_LOG_FIELDS}
                  FROM request_logs
                  WHERE capture_path IN (${placeholders})
                `
              )
              .all(...chunk) as Array<Record<string, unknown>>
          ).map(rowToLogEntry)
          : [];
        const result = this.options.db
          .prepare(
            `UPDATE request_logs SET capture_path = NULL, capture_status = 'purged' WHERE capture_path IN (${placeholders})`
          )
          .run(...chunk);
        if (Number(result.changes) === 0) {
          continue;
        }
        purged.push(...entries.map((entry) => ({
          ...entry,
          capture_path: null,
          capture_status: "purged" as const
        })));
      }
      return purged;
    } catch (error) {
      this.options.recordPersistenceFailure("mark captures purged", error);
      return [];
    }
  }

  markCapturePurgedByRequestId(requestId: string): RequestLogEntry | null {
    try {
      const rows = (
        this.options.db
          .prepare(
            `
              SELECT ${RECENT_LOG_FIELDS}
              FROM request_logs
              WHERE request_id = ?
              LIMIT 2
            `
          )
          .all(requestId) as Array<Record<string, unknown>>
      ).map(rowToLogEntry);
      if (rows.length !== 1) {
        return null;
      }
      const result = this.options.db
        .prepare(
          "UPDATE request_logs SET capture_path = NULL, capture_status = 'purged' WHERE request_id = ?"
        )
        .run(requestId);
      if (Number(result.changes) === 0) {
        return null;
      }
      return {
        ...rows[0],
        capture_path: null,
        capture_status: "purged"
      };
    } catch (error) {
      this.options.recordPersistenceFailure("mark request capture purged", error);
      return null;
    }
  }

  updateCapture(
    requestId: string,
    capturePath: string | null,
    captureStatus: "none" | "present"
  ): void {
    try {
      this.options.db
        .prepare(
          "UPDATE request_logs SET capture_path = ?, capture_status = ? WHERE request_id = ? AND capture_status = 'pending'"
        )
        .run(capturePath, captureStatus, requestId);
    } catch (error) {
      this.options.recordPersistenceFailure("update request capture", error);
      throw error;
    }
  }
}
