import type { DatabaseSync } from "node:sqlite";
import { LOG_EFFECTIVE_MODEL_SQL, readCount } from "./logger-helpers.js";
import {
  LOG_FACET_CLASSIFICATION_VERSION,
  LOG_FACET_REBUILD_SQL,
  LOG_FACET_SCHEMA_SQL,
  LOG_INTERNAL_STATE_SCHEMA_SQL,
  MIGRATION_COLUMNS,
  STORED_BODIES_SQL
} from "./logger-schema.js";
import { readFacetTotal } from "./logger-page.js";
import { extractResponseModelFromText } from "./response-model.js";

export interface LogMigrationContext {
  db: DatabaseSync;
  databasePath: string;
  recordPersistenceFailure: (operation: string, error: unknown) => void;
}

const RESPONSE_MODEL_BACKFILL_BATCH_ROWS = 200;

/**
 * Rows whose response_model_source is derivable as 'target_fallback'.
 * Deliberately kept as one fragment reused by both the SET and the WHERE: the
 * WHERE's `NOT (...)` form is NOT the same as `response_model_source <> CASE`,
 * because `stream_outcome IS NULL AND request_type = 'stream'` makes this
 * expression SQL NULL, so `NOT (NULL)` is falsy and those rows are left alone.
 */
const RESPONSE_MODEL_TARGET_FALLBACK_SQL = `status >= 200 AND status < 300
  AND error_summary IS NULL
  AND (
    stream_outcome = 'success' OR
    (stream_outcome IS NULL AND request_type <> 'stream')
  )
  AND target_model IS NOT NULL`;

const RESPONSE_MODEL_SOURCE_CASE_SQL = `CASE
  WHEN response_model IS NOT NULL THEN 'upstream'
  WHEN ${RESPONSE_MODEL_TARGET_FALLBACK_SQL}
  THEN 'target_fallback'
  ELSE 'unavailable'
END`;

export function migratePersistedSchema(db: DatabaseSync): void {
  const existingColumns = new Set(
    (
      db.prepare("PRAGMA table_info(request_logs)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name)
  );

  for (const [name, definition] of Object.entries(MIGRATION_COLUMNS)) {
    if (!existingColumns.has(name)) {
      db.exec(`ALTER TABLE request_logs ADD COLUMN ${name} ${definition};`);
    }
  }

  reconcileBodyStatuses(db);
  ensureRequestIdIndex(db);
  ensureLogQueryIndexes(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_request_logs_capture_path
      ON request_logs(capture_path)
      WHERE capture_path IS NOT NULL;
  `);
}

/**
 * Profile and scene page filters were added after the original schema and
 * previously scanned the whole table before ORDER BY id. Keep the footprint
 * small: two covering id-ordered indexes are enough for the log page; stats
 * ranges continue to use the existing time/route indexes and the worker cache.
 * The effective-model expression index lets the unfiltered model facet aggregate
 * scan the narrow index (and drop the GROUP BY temp B-tree) and lets the exact
 * model filter seek instead of scanning the table.
 */
function ensureLogQueryIndexes(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_request_logs_profile_id
      ON request_logs(profile_id, id DESC)
      WHERE profile_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_request_logs_scene_id
      ON request_logs(claude_scene, id DESC)
      WHERE claude_scene IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_request_logs_effective_model
      ON request_logs((${LOG_EFFECTIVE_MODEL_SQL}));
  `);
}

function reconcileBodyStatuses(db: DatabaseSync): void {
  db
    .prepare(
      `
        UPDATE request_logs
        SET body_status = 'present'
        WHERE (${STORED_BODIES_SQL})
        AND body_status <> 'present'
      `
    )
    .run();
  db
    .prepare(
      `
        UPDATE request_logs
        SET body_status = 'none'
        WHERE incoming_request_body IS NULL
          AND upstream_request_body IS NULL
          AND upstream_response_body IS NULL
          AND client_response_body IS NULL
          AND body_status NOT IN ('none', 'purged')
      `
    )
    .run();
}

export function ensureFacetSummary(db: DatabaseSync): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_request_log_facets_insert;
    DROP TRIGGER IF EXISTS trg_request_log_facets_delete;
  `);
  db.exec(LOG_FACET_SCHEMA_SQL);
  db.exec(LOG_INTERNAL_STATE_SCHEMA_SQL);
  const persistedTotal = readCount(
    db.prepare("SELECT COUNT(*) AS count FROM request_logs").get()
  );
  const facetTotal = readFacetTotal(db, {});
  const facetVersionRow = db.prepare(
    "SELECT value FROM request_log_internal_state WHERE key = 'facet_classification_version'"
  ).get() as { value?: unknown } | undefined;
  const facetVersion = typeof facetVersionRow?.value === "string" ? facetVersionRow.value : null;
  if (facetTotal === persistedTotal && facetVersion === LOG_FACET_CLASSIFICATION_VERSION) {
    return;
  }

  db.exec("BEGIN");
  try {
    db.exec(LOG_FACET_REBUILD_SQL);
    db.prepare(`
      INSERT INTO request_log_internal_state (key, value)
      VALUES ('facet_classification_version', ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `).run(LOG_FACET_CLASSIFICATION_VERSION);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function ensureRequestIdIndex(db: DatabaseSync): void {
  const indexes = db.prepare("PRAGMA index_list(request_logs)").all() as Array<{
    name: string;
    unique: number;
  }>;
  const requestIdIndex = indexes.find((index) => index.name === "idx_request_logs_request_id");
  if (requestIdIndex?.unique === 1) {
    db.exec("DROP INDEX idx_request_logs_request_id;");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_request_logs_request_id ON request_logs(request_id);"
  );
}

/**
 * Walked in id-ordered batches rather than read whole. `.all()` pulled *both*
 * stored bodies of every pending row into memory at once, which with
 * `persist_body=true` scales to the database size cap — a startup-time spike
 * measured in the same order as the 1 GiB default. The cursor advances past rows
 * whose extraction found nothing, so a batch cannot repeat; those rows are
 * re-examined on the next startup, which is bounded work and the reason the
 * batch size is small.
 */
export function backfillResponseModels(context: LogMigrationContext): void {
  const { db, databasePath, recordPersistenceFailure } = context;
  const select = db.prepare(
    `
      SELECT id, upstream_response_body, client_response_body
      FROM request_logs
      WHERE response_model IS NULL
        AND id > ?
        AND (
          (upstream_response_body IS NOT NULL AND length(upstream_response_body) > 0) OR
          (client_response_body IS NOT NULL AND length(client_response_body) > 0)
        )
      ORDER BY id
      LIMIT ?
    `
  );
  const update = db.prepare("UPDATE request_logs SET response_model = ? WHERE id = ?");
  let cursor = 0;

  try {
    for (;;) {
      const rows = select.all(cursor, RESPONSE_MODEL_BACKFILL_BATCH_ROWS) as Array<{
        id: number;
        upstream_response_body: string | null;
        client_response_body: string | null;
      }>;
      if (rows.length === 0) {
        return;
      }

      db.exec("BEGIN");
      try {
        for (const row of rows) {
          const responseModel =
            extractResponseModelFromText(row.upstream_response_body ?? "") ??
            extractResponseModelFromText(row.client_response_body ?? "");
          if (responseModel) {
            update.run(responseModel, row.id);
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      cursor = rows[rows.length - 1].id;
    }
  } catch (error) {
    recordPersistenceFailure("backfill response models", error);
    console.error(`Failed to backfill response models in ${databasePath}.`, error);
  }
}

export function backfillResponseModelSources(context: LogMigrationContext): void {
  const { db, databasePath, recordPersistenceFailure } = context;
  try {
    db.exec("BEGIN");
    db
      .prepare(
        `
          UPDATE request_logs
          SET response_model_source = ${RESPONSE_MODEL_SOURCE_CASE_SQL}
          WHERE (response_model IS NOT NULL AND response_model_source <> 'upstream')
            OR (
              response_model IS NULL
              AND ${RESPONSE_MODEL_TARGET_FALLBACK_SQL}
              AND response_model_source <> 'target_fallback'
            )
            OR (
              response_model IS NULL
              AND NOT (${RESPONSE_MODEL_TARGET_FALLBACK_SQL})
              AND response_model_source <> 'unavailable'
            )
        `
      )
      .run();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original persistence failure.
    }
    recordPersistenceFailure("backfill response model sources", error);
    console.error(`Failed to backfill response model sources in ${databasePath}.`, error);
  }
}
