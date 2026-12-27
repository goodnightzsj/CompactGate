import type { LiveRequestEntry, LiveRequestSnapshotEntry } from "../shared/types.js";

export type { LiveRequestEntry, LiveRequestSnapshotEntry };

export const MAX_LIVE_REQUESTS = 64;

/**
 * Bounded in-memory view of requests that have not finished yet. Entries are
 * diagnostic metadata only (ids, method, pathname, selection labels), never
 * bodies, headers or credentials, and the tracker never grows past
 * `maxEntries`: the oldest in-flight entry is evicted when a burst exceeds it.
 * Every mutation that changes the snapshot dispatches a `change` Event so the
 * Studio event stream can push updates instead of waiting for a poll.
 */
export class LiveRequestTracker extends EventTarget {
  private readonly entries = new Map<string, LiveRequestEntry>();

  constructor(private readonly maxEntries = MAX_LIVE_REQUESTS) {
    super();
  }

  get size(): number {
    return this.entries.size;
  }

  begin(entry: { request_id: string; method: string; path: string; started_at: string }): void {
    if (this.entries.has(entry.request_id)) return;
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(entry.request_id, {
      ...entry,
      route: null,
      profile_id: null,
      upstream_host: null,
      phase: "reading",
      attempt: 0
    });
    this.notifyChange();
  }

  annotate(
    requestId: string,
    patch: Partial<Pick<LiveRequestEntry, "route" | "profile_id" | "upstream_host" | "phase" | "attempt">>
  ): void {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    let changed = false;
    if (patch.route !== undefined && entry.route !== patch.route) {
      entry.route = patch.route;
      changed = true;
    }
    if (patch.profile_id !== undefined && entry.profile_id !== patch.profile_id) {
      entry.profile_id = patch.profile_id;
      changed = true;
    }
    if (patch.upstream_host !== undefined && entry.upstream_host !== patch.upstream_host) {
      entry.upstream_host = patch.upstream_host;
      changed = true;
    }
    if (patch.phase !== undefined && entry.phase !== patch.phase) {
      entry.phase = patch.phase;
      changed = true;
    }
    if (patch.attempt !== undefined && entry.attempt !== patch.attempt) {
      entry.attempt = patch.attempt;
      changed = true;
    }
    if (changed) this.notifyChange();
  }

  end(requestId: string): void {
    if (this.entries.delete(requestId)) this.notifyChange();
  }

  snapshot(now = Date.now()): LiveRequestSnapshotEntry[] {
    return [...this.entries.values()].map((entry) => {
      const started = Date.parse(entry.started_at);
      return {
        ...entry,
        elapsed_ms: Number.isFinite(started) ? Math.max(0, Math.round(now - started)) : 0
      };
    });
  }

  private notifyChange(): void {
    this.dispatchEvent(new Event("change"));
  }
}
