import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveConfigSidecarPath } from "./config-file-repository.js";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { WebSearchCapabilityStore } from "./web-search-capabilities.js";
import type {
  LogBodyPurgeResult,
  LogPersistenceHealth,
  LogStatsSnapshot,
  LogUsageStatsSnapshot,
  LogAnalyticsSnapshot,
  RequestLogEntry,
  RequestLogPage,
  RouteKind,
  StoredLogBodies,
} from "../shared/types.js";
import {
  type LogPageOptions,
  lookupSingleRow,
  readBodyStatus,
  readCount,
  readCaptureStatus
} from "./logger-helpers.js";
import {
  LOG_TABLE_SQL,
  PROVIDER_STATE_BINDING_SCHEMA_SQL,
  PROVIDER_STATE_RECOVERY_EVIDENCE_SCHEMA_SQL,
  readLogEntriesByRequestId,
  STORED_BODIES_SQL
} from "./logger-schema.js";
import {
  backfillResponseModels,
  backfillResponseModelSources,
  ensureFacetSummary,
  migratePersistedSchema,
  type LogMigrationContext
} from "./logger-migrations.js";
import { readLogStats, type LogStatsOptions } from "./logger-analytics.js";
import { LogStatsReader } from "./log-stats-reader.js";
import { readLogPage, readLogRows } from "./logger-page.js";
import type { ProviderStateBinding } from "./provider-state-binding.js";
import { ProviderStateLogStore } from "./logger-provider-state.js";
import { CaptureStateLogStore } from "./logger-capture-state.js";
import { ProviderStateRecoveryStore } from "./provider-state-recovery-store.js";

export interface RequestLoggerOptions {
  maxDatabaseBytes?: number;
  deferStoragePrune?: boolean;
}

export const DEFAULT_MAX_LOG_DATABASE_BYTES = 1024 * 1024 * 1024;

const STORAGE_PRUNE_DELETE_FRACTION = 0.1;
/** Ceiling on one pass's delete, so a wildly over-cap database still keeps recent rows. */
const STORAGE_PRUNE_MAX_DELETE_FRACTION = 0.9;
const STORAGE_PRUNE_MIN_DELETE_ROWS = 100;
const STORAGE_PRUNE_MAX_PASSES = 20;
/** Under SQLite's bound-parameter ceiling, with room to spare on older builds. */
const DATABASE_SIZE_CHECK_INTERVAL_MS = 30_000;
const STORAGE_PRUNE_YIELD_MS = 5;
const STORAGE_RECLAIM_PAGES = 256;
const STORAGE_REPACK_ROWS = 200;
export function resolveLogDatabasePath(configPath: string): string {
  return resolveConfigSidecarPath(configPath, "logs.sqlite");
}

export class RequestLogger extends EventTarget {
  readonly providerStateRecovery: ProviderStateRecoveryStore;
  readonly webSearchCapabilities: WebSearchCapabilityStore;
  private readonly db: DatabaseSync;

  private readonly providerState: ProviderStateLogStore;

  private readonly captureState: CaptureStateLogStore;

  private readonly databasePath: string;

  private statsReader: LogStatsReader | null = null;

  private pageReader: LogStatsReader | null = null;

  private maxDatabaseBytes: number | null;

  private closed = false;

  private readonly deferStoragePrune: boolean;

  private scheduledStoragePrune: NodeJS.Timeout | null = null;

  private storagePruneInProgress = false;

  private storagePruneSteps: Generator<void> | null = null;

  private storagePruneRequested = false;

  private readonly bodyPurges = new Set<Promise<LogBodyPurgeResult>>();

  private persistErrorCount = 0;

  private lastPersistError: string | null = null;

  private lastPersistErrorAt: string | null = null;

  private sizeWarningIssued = false;

  private lastDatabaseSizeCheckAt = 0;

  private cachedAddStatement: StatementSync | null = null;

  private cachedRecoveryStatement: StatementSync | null = null;

  constructor(
    private keepRecent: number,
    databasePath: string,
    options: RequestLoggerOptions = {}
  ) {
    super();
    const resolvedPath = path.resolve(databasePath);
    mkdirSync(path.dirname(resolvedPath), { recursive: true });
    this.databasePath = resolvedPath;
    this.maxDatabaseBytes = normalizeMaxDatabaseBytes(options.maxDatabaseBytes);
    this.deferStoragePrune = options.deferStoragePrune === true;
    this.db = new DatabaseSync(resolvedPath);
    this.providerState = new ProviderStateLogStore({
      db: this.db,
      databasePath: this.databasePath,
      recordPersistenceFailure: (operation, error) => this.recordPersistenceFailure(operation, error)
    });
    this.captureState = new CaptureStateLogStore({
      db: this.db,
      recordPersistenceFailure: (operation, error) => this.recordPersistenceFailure(operation, error)
    });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    try {
      this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      if (this.db.prepare("PRAGMA auto_vacuum;").get()?.auto_vacuum !== 2) {
        // Existing NONE databases need one rebuild before accepting requests.
        this.db.exec("VACUUM;");
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.db.exec(LOG_TABLE_SQL);
    this.db.exec(PROVIDER_STATE_BINDING_SCHEMA_SQL);
    this.db.exec(PROVIDER_STATE_RECOVERY_EVIDENCE_SCHEMA_SQL);
    this.webSearchCapabilities = new WebSearchCapabilityStore(this.db);
    this.providerStateRecovery = new ProviderStateRecoveryStore(this.db, error => {
      this.recordPersistenceFailure("persist provider-state recovery", error);
      console.error("Failed to persist provider-state recovery; the upstream response is unchanged.", error);
    });
    const migrations: LogMigrationContext = {
      db: this.db,
      databasePath: this.databasePath,
      recordPersistenceFailure: (operation, error) => this.recordPersistenceFailure(operation, error)
    };
    migratePersistedSchema(this.db);
    ensureFacetSummary(this.db);
    this.captureState.reconcileInterruptedCaptures();
    backfillResponseModels(migrations);
    backfillResponseModelSources(migrations);
    if (this.deferStoragePrune) {
      this.checkDatabaseSize();
    } else {
      this.prunePersistedStorage();
    }
  }

  configure(options: { keepRecent: number; maxDatabaseBytes: number }): void {
    this.keepRecent = options.keepRecent;
    this.maxDatabaseBytes = normalizeMaxDatabaseBytes(options.maxDatabaseBytes);
    this.sizeWarningIssued = false;
    // An explicit reconfigure is an operator action, so let its size check run now
    // rather than waiting out the sampling interval.
    this.lastDatabaseSizeCheckAt = 0;
    this.requestStoragePrune();
    this.checkDatabaseSize();
  }

  getDatabasePath(): string {
    return this.databasePath;
  }

  getPersistenceHealth(): LogPersistenceHealth {
    return {
      database_path: this.databasePath,
      database_bytes: this.databaseFootprintBytes(),
      database_max_bytes: this.maxDatabaseBytes,
      persist_error_count: this.persistErrorCount,
      last_persist_error: this.lastPersistError,
      last_persist_error_at: this.lastPersistErrorAt
    };
  }

  findProviderStateBinding(identityHashes: string[], now = Date.now()): ProviderStateBinding | null {
    return this.providerState.findProviderStateBinding(identityHashes, now);
  }

  rememberProviderStateBinding(
    identityHashes: string[],
    binding: Omit<ProviderStateBinding, "expiresAt">,
    now = Date.now(),
    version = now
  ): boolean {
    return this.providerState.rememberProviderStateBinding(identityHashes, binding, now, version);
  }

  hasProviderStateRecoveryEvidence(evidenceKey: string, now = Date.now()): boolean {
    return this.providerState.hasProviderStateRecoveryEvidence(evidenceKey, now);
  }

  rememberProviderStateRecoveryEvidence(
    evidenceKey: string,
    kind: "target_health" | "legacy_failure" | "confirmed_window",
    ttlMs: number,
    now = Date.now()
  ): number {
    return this.providerState.rememberProviderStateRecoveryEvidence(evidenceKey, kind, ttlMs, now);
  }

  add(entry: RequestLogEntry): number | undefined {
    let sequence: number | undefined;
    try {
      // One transaction for both statements: the UPDATE below targets
      // `last_insert_rowid()`, so a failure between them would leave a row whose
      // recovery metadata is silently missing rather than absent-by-design.
      this.db.exec("BEGIN IMMEDIATE;");
      const inserted = this.addStatement()
        .run(
          entry.time,
          entry.completed_at,
          entry.route,
          entry.compaction_mode ?? null,
          entry.compaction_detection_source ?? null,
          entry.method,
          entry.path,
          entry.endpoint,
          entry.request_type,
          entry.reasoning_effort,
          entry.request_summary,
          entry.incoming_request_body,
          entry.upstream_request_body,
          entry.upstream_response_body,
          entry.client_response_body,
          entry.body_status,
          entry.compact_response_normalized ? 1 : 0,
          entry.compact_response_normalize_reason,
          entry.compact_response_synthetic_source,
          entry.compaction_diagnostics ? JSON.stringify(entry.compaction_diagnostics) : null,
          entry.source_model,
          entry.target_model,
          entry.response_model,
          entry.response_model_source ?? (entry.response_model ? "upstream" : "unavailable"),
          entry.status,
          entry.upstream_status ?? null,
          entry.stream_terminal_event ?? null,
          entry.client_disconnect_phase ?? "none",
          entry.stream_outcome ?? null,
          entry.result_category ?? null,
          entry.stream_oversized_event_count ?? 0,
          entry.upstream_response_truncated ? 1 : 0,
          entry.duration_ms,
          entry.first_token_ms,
          entry.generation_sample ? JSON.stringify(entry.generation_sample) : null,
          entry.input_tokens,
          entry.output_tokens,
          entry.cached_input_tokens,
          entry.cached_output_tokens,
          entry.cache_read_input_tokens,
          entry.cache_creation_input_tokens,
          entry.reasoning_tokens,
          entry.additive_cached_input_tokens ? 1 : 0,
          entry.additive_cached_output_tokens ? 1 : 0,
          entry.total_tokens,
          entry.upstream_host,
          entry.user_agent,
          entry.key_name,
          entry.request_id,
          entry.error_summary,
          entry.capture_path,
          entry.capture_status,
          entry.claude_scene ?? null,
          entry.profile_id ?? null,
          entry.profile_name ?? null
      );
      if (entry.provider_state_portability || entry.web_search_recovery || entry.decision_trace) {
        this.recoveryStatement().run(
          entry.provider_state_portability ? JSON.stringify(entry.provider_state_portability) : null,
          entry.web_search_recovery ? JSON.stringify(entry.web_search_recovery) : null,
          entry.decision_trace ? JSON.stringify(entry.decision_trace) : null
        );
      }
      this.db.exec("COMMIT;");
      sequence = Number(inserted.lastInsertRowid);
      // Both prunes open their own write transactions, so they must run after the
      // commit above rather than nested inside it.
      this.requestStoragePrune();
      this.checkDatabaseSize();
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Preserve the original SQLite failure.
      }
      this.recordPersistenceFailure("persist request log", error);
      console.error(`Failed to persist request log to ${this.databasePath}.`, error);
    }
    return sequence;
  }

  /**
   * Prepared once and reused: `add` runs on every proxied request, and re-parsing
   * the wide INSERT per call is pure overhead on the hot path. Cached lazily so
   * constructing a logger still costs nothing until the first write, and because
   * `migratePersistedSchema` must have added its columns before the statement is
   * compiled against them.
   */
  private addStatement(): StatementSync {
    this.cachedAddStatement ??= this.db.prepare(`
      INSERT INTO request_logs (
        time,
        completed_at,
        route,
        compaction_mode,
        compaction_detection_source,
        method,
        path,
        endpoint,
        request_type,
        reasoning_effort,
        request_summary,
        incoming_request_body,
        upstream_request_body,
        upstream_response_body,
        client_response_body,
        body_status,
        compact_response_normalized,
        compact_response_normalize_reason,
        compact_response_synthetic_source,
        compaction_diagnostics,
        source_model,
        target_model,
        response_model,
        response_model_source,
        status,
        upstream_status,
        stream_terminal_event,
        client_disconnect_phase,
        stream_outcome,
        result_category,
        stream_oversized_event_count,
        upstream_response_truncated,
        duration_ms,
        first_token_ms,
        generation_sample,
        input_tokens,
        output_tokens,
        cached_input_tokens,
        cached_output_tokens,
        cache_read_input_tokens,
        cache_creation_input_tokens,
        reasoning_tokens,
        additive_cached_input_tokens,
        additive_cached_output_tokens,
        total_tokens,
        upstream_host,
        user_agent,
        key_name,
        request_id,
        error_summary,
        capture_path,
        capture_status,
        claude_scene,
        profile_id,
        profile_name
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?
      )
    `);
    return this.cachedAddStatement;
  }

  private recoveryStatement(): StatementSync {
    this.cachedRecoveryStatement ??= this.db.prepare(`
      UPDATE request_logs
      SET provider_state_portability = ?, web_search_recovery = ?, decision_trace = ?
      WHERE id = last_insert_rowid()
    `);
    return this.cachedRecoveryStatement;
  }

  recent(route?: RouteKind): RequestLogEntry[] {
    return this.recentLogs({ route, limit: this.keepRecent });
  }

  /**
   * The rows without the facet counts. `page()` runs five extra count queries to
   * build the Studio's filter sidebar; a caller that only reads `.logs` paid for
   * all five and discarded them — including the per-compaction protocol lookup and
   * the health probe, which run far more often than anyone opens the log table.
   */
  recentLogs(options: { route?: RouteKind; limit: number; offset?: number }): RequestLogEntry[] {
    return readLogRows(this.db,
      { route: options.route },
      Math.max(1, Math.floor(options.limit)),
      options.offset ?? 0
    );
  }


  page(options: LogPageOptions): RequestLogPage {
    return readLogPage(this.db, options);
  }

  async pageAsync(options: LogPageOptions, signal?: AbortSignal): Promise<RequestLogPage> {
    if (signal?.aborted) throw signal.reason;
    if (this.closed) throw new Error("Request logger is closed.");
    if (!options.search && !options.drilldown && !options.host && !options.status && options.responseModel === undefined && options.keyName === undefined && options.minDurationMs === undefined && options.maxDurationMs === undefined && options.minFirstTokenMs === undefined && options.maxFirstTokenMs === undefined && options.minPostFirstTokenMs === undefined && options.maxPostFirstTokenMs === undefined && options.minGenerationTps === undefined && options.maxGenerationTps === undefined && options.outcome === undefined && options.endpoint === undefined && options.statusCode === undefined && options.errorSummary === undefined && options.searchRecovery === undefined && options.claudeScene === undefined && options.profileId === undefined) return this.page(options);
    // Filtered pages get their own worker lane so a long statistics query
    // never queues them, and page browsing cannot evict the stats cache.
    this.pageReader ??= new LogStatsReader(this.databasePath);
    return this.pageReader.readPage(options, signal);
  }

  stats(options: LogStatsOptions & { view: "usage" }): LogUsageStatsSnapshot;
  stats(options: LogStatsOptions & { view?: undefined }): LogStatsSnapshot;
  stats(options: LogStatsOptions): LogAnalyticsSnapshot;
  stats(options: LogStatsOptions): LogAnalyticsSnapshot {
    return readLogStats(this.db, options);
  }

  statsAsync(options: LogStatsOptions & { view: "usage" }, signal?: AbortSignal): Promise<LogUsageStatsSnapshot>;
  statsAsync(options: LogStatsOptions & { view?: undefined }, signal?: AbortSignal): Promise<LogStatsSnapshot>;
  statsAsync(options: LogStatsOptions, signal?: AbortSignal): Promise<LogAnalyticsSnapshot>;
  statsAsync(options: LogStatsOptions, signal?: AbortSignal): Promise<LogAnalyticsSnapshot> {
    if (this.closed) return Promise.reject(new Error("Request logger is closed."));
    this.statsReader ??= new LogStatsReader(this.databasePath);
    return this.statsReader.read(options, signal);
  }

  /** Starts both log read workers ahead of the first statistics snapshot or
   * filtered page request; server startup calls this once the logger is ready. */
  prewarmReadWorkers(): void {
    if (this.closed) return;
    this.statsReader ??= new LogStatsReader(this.databasePath);
    this.pageReader ??= new LogStatsReader(this.databasePath);
    this.statsReader.prewarm();
    this.pageReader.prewarm();
  }

  getByRequestId(requestId: string):
    | { status: "found"; entry: RequestLogEntry }
    | { status: "not_found" }
    | { status: "multiple" } {
    const lookup = lookupSingleRow(readLogEntriesByRequestId(this.db, requestId));
    if (lookup.status !== "found") {
      return lookup;
    }
    return { status: "found", entry: lookup.row };
  }

  /**
   * Reads the four persisted body columns for one request. These columns are
   * never part of list, SSE or by-ID responses; callers load them explicitly.
   */
  getStoredBodies(requestId: string):
    | { status: "found"; bodies: StoredLogBodies }
    | { status: "not_found" }
    | { status: "multiple" } {
    const rows = this.db
      .prepare(
        `
          SELECT request_id, body_status, incoming_request_body, upstream_request_body,
                 upstream_response_body, client_response_body
          FROM request_logs
          WHERE request_id = ?
          LIMIT 2
        `
      )
      .all(requestId) as Array<Record<string, unknown>>;
    const lookup = lookupSingleRow(rows);
    if (lookup.status !== "found") {
      return lookup;
    }
    const row = lookup.row;
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    return {
      status: "found",
      bodies: {
        request_id: requestId,
        body_status: readBodyStatus(row.body_status),
        incoming_request_body: text(row.incoming_request_body),
        upstream_request_body: text(row.upstream_request_body),
        upstream_response_body: text(row.upstream_response_body),
        client_response_body: text(row.client_response_body)
      }
    };
  }

  getCaptureByRequestId(requestId: string):
    | {
        status: "found";
        capturePath: string | null;
        captureStatus: RequestLogEntry["capture_status"];
      }
    | { status: "not_found" }
    | { status: "multiple" } {
    const rows = this.db
      .prepare(
        `
          SELECT capture_path, capture_status
          FROM request_logs
          WHERE request_id = ?
          LIMIT 2
        `
      )
      .all(requestId) as Array<Record<string, unknown>>;
    const lookup = lookupSingleRow(rows);
    if (lookup.status !== "found") {
      return lookup;
    }

    return {
      status: "found",
      capturePath: typeof lookup.row.capture_path === "string" ? lookup.row.capture_path : null,
      captureStatus: readCaptureStatus(lookup.row.capture_status)
    };
  }

  async purgeStoredBodies(): Promise<LogBodyPurgeResult> {
    const purge = this.purgeStoredBodiesInSteps();
    this.bodyPurges.add(purge);
    try { return await purge; }
    finally { this.bodyPurges.delete(purge); }
  }

  private async pauseReadWorkers<T>(operation: () => T): Promise<T> {
    const releases: Array<() => void> = [];
    try {
      // Hold in a fixed order so concurrent maintenance callers cannot deadlock.
      if (this.statsReader) releases.push(await this.statsReader.hold());
      if (this.pageReader) releases.push(await this.pageReader.hold());
      return operation();
    } finally {
      for (const release of releases) release();
    }
  }

  private async runStorageStep<T>(operation: () => T): Promise<T> {
    if (this.closed) throw new Error("Request logger is closed.");
    return this.pauseReadWorkers(operation);
  }

  private async purgeStoredBodiesInSteps(): Promise<LogBodyPurgeResult> {
    const { databaseBytesBefore, rowCountBefore, rowsCleared } = await this.runStorageStep(() => {
      const databaseBytesBefore = this.databaseFootprintBytes();
      const rowCountBefore = this.persistedRowCount();
      const rowsCleared = this.clearPersistedBodies();
      // Publish the committed change while observers can still read the open DB.
      if (rowsCleared > 0) this.dispatchEvent(new Event("storage-pruned"));
      return { databaseBytesBefore, rowCountBefore, rowsCleared };
    });
    const steps = this.reclaimSqliteStorage(true);
    try {
      // A retry must reclaim space even if the previous UPDATE already committed.
      await delay(STORAGE_PRUNE_YIELD_MS);
      while (!(await this.runStorageStep(() => steps.next())).done) {
        await delay(STORAGE_PRUNE_YIELD_MS);
      }
      return await this.runStorageStep(() => ({
        rows_cleared: rowsCleared,
        row_count_before: rowCountBefore,
        row_count_after: this.persistedRowCount(),
        database_bytes_before: databaseBytesBefore,
        database_bytes_after: this.databaseFootprintBytes()
      }));
    } catch (error) {
      throw new Error(
        `Cleared bodies from ${rowsCleared} log rows, but SQLite space reclamation failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    } finally {
      steps.return(undefined);
    }
  }

  close(): Promise<void> {
    if (this.closed) {
      return this.waitForStorageClose();
    }

    this.closed = true;
    if (this.scheduledStoragePrune) {
      clearTimeout(this.scheduledStoragePrune);
      this.scheduledStoragePrune = null;
    }
    // Returning a paused iterator publishes any already-committed changes.
    if (!this.storagePruneInProgress) this.storagePruneSteps?.return(undefined);
    this.storagePruneSteps = null;
    this.storagePruneRequested = false;
    const closed = this.waitForStorageClose();
    this.db.close();
    return closed;
  }

  private async waitForStorageClose(): Promise<void> {
    await Promise.all([this.statsReader?.close(), this.pageReader?.close(), Promise.allSettled(this.bodyPurges)]);
  }

  private hasReadWorkers(): boolean {
    return this.statsReader !== null || this.pageReader !== null;
  }

  private requestStoragePrune(): void {
    if (this.maxDatabaseBytes === null) {
      return;
    }

    if (!this.deferStoragePrune && !this.hasReadWorkers()) {
      this.prunePersistedStorage();
      return;
    }

    if (this.closed) return;
    if (this.storagePruneSteps || this.storagePruneInProgress) {
      this.storagePruneRequested = true;
      return;
    }
    if (this.scheduledStoragePrune) {
      return;
    }

    const advance = async () => {
      this.scheduledStoragePrune = null;
      if (this.closed) return;
      const steps = this.storagePruneSteps ??= this.prunePersistedStorageSteps();
      let done = false;
      try {
        const step = () => {
          this.storagePruneInProgress = true;
          try { return (this.maxDatabaseBytes === null ? steps.return(undefined) : steps.next()).done === true; }
          finally { this.storagePruneInProgress = false; }
        };
        done = await this.pauseReadWorkers(step);
      } catch (error) {
        steps.return(undefined);
        done = true;
        if (!this.closed) {
          this.recordPersistenceFailure("prune request log database", error);
          console.error("Failed to schedule request log database pruning.", error);
        }
      }
      if (this.closed) {
        steps.return(undefined);
        return;
      }
      if (!done) {
        // A timer boundary lets multi-stage network I/O progress between SQL calls.
        this.scheduledStoragePrune = setTimeout(advance, STORAGE_PRUNE_YIELD_MS);
        return;
      }
      this.storagePruneSteps = null;
      if (this.storagePruneRequested) {
        this.storagePruneRequested = false;
        this.requestStoragePrune();
      }
    };
    this.scheduledStoragePrune = setTimeout(advance, 0);
  }

  private prunePersistedStorage(): void {
    const steps = this.prunePersistedStorageSteps();
    while (!steps.next().done) { /* Synchronous callers keep their completion contract. */ }
  }

  private *prunePersistedStorageSteps(): Generator<void> {
    if (this.maxDatabaseBytes === null) {
      return;
    }

    let changed = false;
    try {
      if (this.databaseFootprintBytes() <= this.maxDatabaseBytes) return;
      // WAL pages can be reclaimed without deleting any saved body.
      this.checkpointSqliteStorage();
      yield;
      if (this.databaseFootprintBytes() > this.maxDatabaseBytes &&
        Number(this.db.prepare("PRAGMA freelist_count;").get()?.freelist_count) > 0) {
        yield* this.reclaimSqliteStorage();
      }
      // This body-first check includes every write made before resuming here.
      this.storagePruneRequested = false;
      if (this.databaseFootprintBytes() > this.maxDatabaseBytes) {
        const rowsCleared = this.clearPersistedBodies();
        if (rowsCleared > 0) {
          changed = true;
          yield;
        }
        // Also finish repacking bodies committed by an interrupted earlier pass.
        yield* this.reclaimSqliteStorage(true);
      }

      let passes = 0;
      while (passes < STORAGE_PRUNE_MAX_PASSES) {
        // Checkpoint before measuring. The prune runs right after inserts, when
        // the WAL is at its fullest, and the footprint counts it — so a database
        // already under its cap can measure far over it, and the overshoot-based
        // delete below would then throw away rows in proportion to WAL bytes
        // that deleting rows cannot shrink.
        this.checkpointSqliteStorage();
        const footprint = this.databaseFootprintBytes();
        if (footprint <= this.maxDatabaseBytes) {
          return;
        }
        // Writes during a pause need a fresh body-first pass before metadata deletion.
        if (this.storagePruneRequested && this.db.prepare(
          `SELECT 1 FROM request_logs WHERE ${STORED_BODIES_SQL} LIMIT 1`
        ).get()) return;

        const rowCount = this.persistedRowCount();
        if (rowCount <= 1) {
          yield* this.reclaimSqliteStorage();
          return;
        }

        // Include the measured overshoot so large reductions converge in few passes.
        const overshootFraction = 1 - this.maxDatabaseBytes / footprint;
        const rowsToDelete = Math.min(
          rowCount - 1,
          Math.max(
            STORAGE_PRUNE_MIN_DELETE_ROWS,
            Math.ceil(rowCount * Math.min(
              STORAGE_PRUNE_MAX_DELETE_FRACTION,
              overshootFraction + STORAGE_PRUNE_DELETE_FRACTION
            ))
          )
        );
        this.deleteOldestPersistedRows(rowsToDelete);
        changed = true;
        yield;
        yield* this.reclaimSqliteStorage();
        passes += 1;
        yield;
      }
    } catch (error) {
      this.recordPersistenceFailure("prune request log database", error);
      console.error(
        `Failed to prune request log database below ${this.maxDatabaseBytes} bytes.`,
        error
      );
    } finally {
      // A later reclamation/checkpoint can fail after rows were already changed.
      // Studios must still invalidate their old window in that case.
      if (changed) this.dispatchEvent(new Event("storage-pruned"));
    }
  }

  private persistedRowCount(): number {
    return readCount(this.db.prepare("SELECT COUNT(*) AS count FROM request_logs").get());
  }

  private clearPersistedBodies(): number {
    const result = this.db
      .prepare(
        `
          UPDATE request_logs
          SET
            incoming_request_body = NULL,
            upstream_request_body = NULL,
            upstream_response_body = NULL,
            client_response_body = NULL,
            body_status = 'purged'
          WHERE ${STORED_BODIES_SQL}
        `
      )
      .run();
    return Number(result.changes);
  }

  private deleteOldestPersistedRows(limit: number): void {
    this.db
      .prepare(
        `
          DELETE FROM request_logs
          WHERE id IN (
            SELECT id
            FROM request_logs
            ORDER BY id ASC
            LIMIT ?
          )
        `
      )
      .run(limit);
  }

  private *reclaimSqliteStorage(repackLogs = false): Generator<void> {
    this.checkpointSqliteStorage();
    if (repackLogs) yield* this.repackPersistedRows();
    // Bound this pass to the initial free pages; later writes request another pass.
    const freePages = Number(this.db.prepare("PRAGMA freelist_count;").get()?.freelist_count);
    for (let remaining = freePages; remaining > 0; remaining -= STORAGE_RECLAIM_PAGES) {
      this.db.exec(`PRAGMA incremental_vacuum(${STORAGE_RECLAIM_PAGES});`);
      this.checkpointSqliteStorage();
      yield;
    }
    this.checkpointSqliteStorage();
  }

  private *repackPersistedRows(): Generator<void> {
    const lastId = Number(this.db.prepare("SELECT MAX(id) AS id FROM request_logs WHERE body_status = 'purged'").get()?.id ?? 0);
    let afterId = 0;
    while (afterId < lastId) {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        // Incremental vacuum cannot reclaim holes inside pages left by body UPDATEs.
        this.db.prepare(`CREATE TEMP TABLE body_purge_repack AS
          SELECT * FROM request_logs WHERE id > ? AND id <= ? AND body_status = 'purged' ORDER BY id LIMIT ?`
        ).run(afterId, lastId, STORAGE_REPACK_ROWS);
        afterId = Number(this.db.prepare("SELECT MAX(id) AS id FROM body_purge_repack").get()?.id ?? lastId);
        this.db.exec(`
          DELETE FROM request_logs WHERE id IN (SELECT id FROM body_purge_repack);
          INSERT INTO request_logs SELECT * FROM body_purge_repack ORDER BY id;
          DROP TABLE body_purge_repack;
          COMMIT;
        `);
      } catch (error) {
        try { this.db.exec("ROLLBACK;"); }
        catch { /* Preserve the original reclamation failure. */ }
        throw error;
      }
      yield;
    }
  }

  private checkpointSqliteStorage(): void {
    const result = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get();
    if (result?.busy !== 0) {
      throw new Error("SQLite checkpoint is busy; storage pruning was not completed.");
    }
  }

  private databaseFootprintBytes(): number {
    return sumExistingFileSizes([
      this.databasePath,
      `${this.databasePath}-wal`,
      `${this.databasePath}-shm`
    ]);
  }

  private recordPersistenceFailure(operation: string, error: unknown): void {
    this.persistErrorCount += 1;
    this.lastPersistError = `${operation}: ${error instanceof Error ? error.message : String(error)}`;
    this.lastPersistErrorAt = new Date().toISOString();
  }

  markCapturePurged(capturePath: string): RequestLogEntry[] {
    return this.captureState.markCapturePurged(capturePath);
  }

  markCapturesPurged(capturePaths: string[], maxEntries: number): RequestLogEntry[] {
    return this.captureState.markCapturesPurged(capturePaths, maxEntries);
  }

  markCapturePurgedByRequestId(requestId: string): RequestLogEntry | null {
    return this.captureState.markCapturePurgedByRequestId(requestId);
  }

  updateCapture(
    requestId: string,
    capturePath: string | null,
    captureStatus: "none" | "present"
  ): void {
    this.captureState.updateCapture(requestId, capturePath, captureStatus);
  }

  private checkDatabaseSize(now = Date.now()): void {
    if (this.sizeWarningIssued) {
      return;
    }
    // Rate-limited: this runs on every log insert and each call is three
    // synchronous `statSync` calls (db + -wal + -shm). It only exists to print a
    // one-shot warning, so sampling it costs nothing but the exact moment the
    // warning appears.
    if (now - this.lastDatabaseSizeCheckAt < DATABASE_SIZE_CHECK_INTERVAL_MS) {
      return;
    }
    this.lastDatabaseSizeCheckAt = now;
    const sizeBytes = this.databaseFootprintBytes();
    const oneGB = 1024 * 1024 * 1024;
    if (sizeBytes >= oneGB) {
      console.warn(
        `[CompactGate] WARNING: SQLite database has reached ${(sizeBytes / oneGB).toFixed(2)} GB. ` +
          "Reduce logging.max_database_bytes or disable logging.persist_body; " +
          "use logging.capture_dir for file-based diagnostics."
      );
      this.sizeWarningIssued = true;
    }
  }
}

function sumExistingFileSizes(paths: string[]): number {
  let total = 0;

  for (const filePath of paths) {
    if (existsSync(filePath)) {
      total += statSync(filePath).size;
    }
  }

  return total;
}

function normalizeMaxDatabaseBytes(value: number | undefined): number | null {
  if (value === undefined) {
    return DEFAULT_MAX_LOG_DATABASE_BYTES;
  }

  if (!Number.isFinite(value)) {
    return null;
  }

  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : null;
}
