import type { DatabaseSync } from "node:sqlite";
import type { ProviderStateBinding } from "./provider-state-binding.js";

const PROVIDER_STATE_BINDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PROVIDER_STATE_BINDINGS = 8_192;
const MAX_PROVIDER_STATE_RECOVERY_EVIDENCE = 8_192;
const PROVIDER_STATE_EXPIRY_SWEEP_INTERVAL_MS = 60_000;

export interface ProviderStateLogStoreOptions {
  db: DatabaseSync;
  databasePath: string;
  recordPersistenceFailure: (operation: string, error: unknown) => void;
}

/**
 * Owns the two provider-state SQLite tables (`provider_state_bindings` and
 * `provider_state_recovery_evidence`). Both are written on the proxy hot path
 * with rate-limited sweeps and small transactional upserts, and neither
 * depends on request-log rows, so they live in their own store instead of
 * RequestLogger's body. Persistence failures are reported through the
 * caller's recorder so logger health keeps counting them.
 */
export class ProviderStateLogStore {
  private lastSweepAt = 0;

  constructor(private readonly options: ProviderStateLogStoreOptions) {}

  findProviderStateBinding(identityHashes: string[], now = Date.now()): ProviderStateBinding | null {
    if (identityHashes.length === 0) {
      return null;
    }

    this.sweepExpiredProviderState(now);
    const query = this.options.db.prepare(`
      SELECT state_domain_id, profile_id, generation, expires_at
      FROM provider_state_bindings
      WHERE identity_hash = ? AND expires_at > ?
    `);
    for (const identityHash of identityHashes) {
      const row = query.get(identityHash, now) as Record<string, unknown> | undefined;
      if (row) {
        return {
          stateDomainId: String(row.state_domain_id),
          profileId: String(row.profile_id),
          generation: Number(row.generation),
          expiresAt: Number(row.expires_at)
        };
      }
    }
    return null;
  }

  rememberProviderStateBinding(
    identityHashes: string[],
    binding: Omit<ProviderStateBinding, "expiresAt">,
    now = Date.now(),
    version = now
  ): boolean {
    if (identityHashes.length === 0) {
      return false;
    }

    const expiresAt = now + PROVIDER_STATE_BINDING_TTL_MS;
    try {
      this.options.db.exec("BEGIN IMMEDIATE;");
      const upsert = this.options.db.prepare(`
        INSERT INTO provider_state_bindings (
          identity_hash, state_domain_id, profile_id, generation, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(identity_hash) DO UPDATE SET
          state_domain_id = excluded.state_domain_id,
          profile_id = excluded.profile_id,
          generation = excluded.generation,
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at
        WHERE excluded.updated_at >= provider_state_bindings.updated_at
          AND excluded.generation >= provider_state_bindings.generation
      `);
      for (const identityHash of identityHashes) {
        upsert.run(
          identityHash,
          binding.stateDomainId,
          binding.profileId,
          binding.generation,
          expiresAt,
          version
        );
      }
      this.options.db.prepare("DELETE FROM provider_state_bindings WHERE expires_at <= ?").run(now);
      this.options.db.prepare(`
        DELETE FROM provider_state_bindings
        WHERE identity_hash IN (
          SELECT identity_hash
          FROM provider_state_bindings
          ORDER BY updated_at DESC, identity_hash DESC
          LIMIT -1 OFFSET ?
        )
      `).run(MAX_PROVIDER_STATE_BINDINGS);
      this.options.db.exec("COMMIT;");
      return true;
    } catch (error) {
      try {
        this.options.db.exec("ROLLBACK;");
      } catch {
        // Preserve the original SQLite failure.
      }
      this.options.recordPersistenceFailure("persist provider-state binding", error);
      console.error(`Failed to persist provider-state binding to ${this.options.databasePath}.`, error);
      return false;
    }
  }

  hasProviderStateRecoveryEvidence(evidenceKey: string, now = Date.now()): boolean {
    this.sweepExpiredProviderState(now);
    return Boolean(this.options.db.prepare(`
      SELECT 1
      FROM provider_state_recovery_evidence
      WHERE evidence_key = ? AND expires_at > ?
    `).get(evidenceKey, now));
  }

  /**
   * Housekeeping only, so it is rate-limited rather than run per read. Both read
   * paths already filter on `expires_at > now`, so correctness never depended on
   * the delete — but each one was a WAL write transaction plus an fsync, twice per
   * primary request, on the hot path.
   */
  private sweepExpiredProviderState(now: number): void {
    if (now - this.lastSweepAt < PROVIDER_STATE_EXPIRY_SWEEP_INTERVAL_MS) {
      return;
    }

    this.lastSweepAt = now;
    try {
      this.options.db.prepare("DELETE FROM provider_state_bindings WHERE expires_at <= ?").run(now);
      this.options.db.prepare("DELETE FROM provider_state_recovery_evidence WHERE expires_at <= ?").run(now);
    } catch (error) {
      this.options.recordPersistenceFailure("sweep expired provider state", error);
    }
  }

  rememberProviderStateRecoveryEvidence(
    evidenceKey: string,
    kind: "target_health" | "legacy_failure" | "confirmed_window",
    ttlMs: number,
    now = Date.now()
  ): number {
    const expiresAt = now + ttlMs;
    try {
      this.options.db.exec("BEGIN IMMEDIATE;");
      this.options.db.prepare(`
        INSERT INTO provider_state_recovery_evidence (
          evidence_key, evidence_kind, observation_count, observed_at, expires_at
        ) VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(evidence_key) DO UPDATE SET
          evidence_kind = excluded.evidence_kind,
          observation_count = CASE
            WHEN provider_state_recovery_evidence.expires_at > excluded.observed_at
              THEN provider_state_recovery_evidence.observation_count + 1
            ELSE 1
          END,
          observed_at = excluded.observed_at,
          expires_at = excluded.expires_at
      `).run(evidenceKey, kind, now, expiresAt);
      const row = this.options.db.prepare(`
        SELECT observation_count
        FROM provider_state_recovery_evidence
        WHERE evidence_key = ?
      `).get(evidenceKey) as Record<string, unknown> | undefined;
      this.options.db.prepare("DELETE FROM provider_state_recovery_evidence WHERE expires_at <= ?").run(now);
      this.options.db.prepare(`
        DELETE FROM provider_state_recovery_evidence
        WHERE evidence_key IN (
          SELECT evidence_key
          FROM provider_state_recovery_evidence
          ORDER BY observed_at DESC, evidence_key DESC
          LIMIT -1 OFFSET ?
        )
      `).run(MAX_PROVIDER_STATE_RECOVERY_EVIDENCE);
      this.options.db.exec("COMMIT;");
      return Number(row?.observation_count ?? 1);
    } catch (error) {
      try {
        this.options.db.exec("ROLLBACK;");
      } catch {
        // Preserve the original SQLite failure.
      }
      this.options.recordPersistenceFailure("persist provider-state recovery evidence", error);
      console.error(`Failed to persist provider-state recovery evidence to ${this.options.databasePath}.`, error);
      return 0;
    }
  }
}
