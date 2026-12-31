/**
 * Small LRU cache for log read snapshots. Every entry is tied to the SQLite
 * `PRAGMA data_version` observed when it was produced; any commit from another
 * connection clears the whole cache so a hit can only return a snapshot of the
 * exact database state that was read.
 */
export class LogReadCache {
  private dataVersion: number | null = null;
  private readonly entries = new Map<string, unknown>();

  constructor(private readonly maxEntries = 16) {}

  get<T>(key: string, dataVersion: number): T | undefined {
    this.sync(dataVersion);
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value as T;
  }

  set<T>(key: string, dataVersion: number, value: T): void {
    this.sync(dataVersion);
    this.entries.set(key, value);
    if (this.entries.size <= this.maxEntries) return;
    const oldest = this.entries.keys().next().value;
    if (oldest !== undefined) this.entries.delete(oldest);
  }

  private sync(dataVersion: number): void {
    if (this.dataVersion === dataVersion) return;
    this.dataVersion = dataVersion;
    this.entries.clear();
  }
}

/**
 * Canonical cache key: object key order must not create separate entries for
 * the same request, and undefined optional fields must be omitted like JSON.
 */
export function logReadCacheKey(kind: "stats" | "page" | "overview-retained", options: object): string {
  return JSON.stringify([kind, canonicalValue(options)]);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(value).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) entries.push([key, canonicalValue(child)]);
    }
    return entries;
  }
  return value;
}
