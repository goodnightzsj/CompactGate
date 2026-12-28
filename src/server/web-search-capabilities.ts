import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "../shared/records.js";

/** Human-readable scope metadata stored next to the opaque scope hash. */
export interface WebSearchScopeDescriptor {
  route: "codex" | "claude";
  protocol: string;
  tool_type: string;
  model: string | null;
  host: string | null;
}

export interface RememberedWebSearchScope {
  route: string | null;
  protocol: string | null;
  tool_type: string | null;
  model: string | null;
  host: string | null;
  observed_at: string;
}

export interface RememberedWebSearchSummary {
  count: number;
  latest_observed_at: string | null;
  entries: RememberedWebSearchScope[];
}

const REMEMBERED_COLUMNS = ["route", "protocol", "tool_type", "model", "host"] as const;

/** Capability evidence contains no requests, credentials or search results. */
export class WebSearchCapabilityStore {
  private readonly probing = new Map<string, Promise<void>>();
  private readonly supported = new Set<string>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS web_search_capabilities (
      scope_hash TEXT PRIMARY KEY, observed_at INTEGER NOT NULL,
      route TEXT, protocol TEXT, tool_type TEXT, model TEXT, host TEXT
    ) WITHOUT ROWID;`);
    // Databases created before scope metadata existed keep their rows (metadata null).
    const columns = new Set((db.prepare("PRAGMA table_info(web_search_capabilities)").all() as Array<{ name: string }>)
      .map(row => row.name));
    for (const column of REMEMBERED_COLUMNS) {
      if (!columns.has(column)) db.exec(`ALTER TABLE web_search_capabilities ADD COLUMN ${column} TEXT`);
    }
  }

  unsupported(scopeHash: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM web_search_capabilities WHERE scope_hash = ?").get(scopeHash));
  }

  /** Concurrent first requests share capability discovery, never another request's answer. */
  async acquireProbe(scopeHash: string, signal: AbortSignal): Promise<(supported: boolean) => void> {
    while (this.probing.has(scopeHash)) {
      await this.probing.get(scopeHash);
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    if (this.unsupported(scopeHash) || this.supported.has(scopeHash)) return () => {};
    let finish!: () => void;
    this.probing.set(scopeHash, new Promise<void>(resolve => { finish = resolve; }));
    return supported => {
      if (supported) {
        this.supported.add(scopeHash);
        if (this.supported.size > 8192) this.supported.delete(this.supported.values().next().value!);
      }
      this.probing.delete(scopeHash);
      finish();
    };
  }

  rememberUnsupported(scopeHash: string, scope?: WebSearchScopeDescriptor): void {
    this.db.prepare(`INSERT INTO web_search_capabilities
      (scope_hash, observed_at, route, protocol, tool_type, model, host)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_hash) DO UPDATE SET observed_at = excluded.observed_at,
        route = COALESCE(excluded.route, web_search_capabilities.route),
        protocol = COALESCE(excluded.protocol, web_search_capabilities.protocol),
        tool_type = COALESCE(excluded.tool_type, web_search_capabilities.tool_type),
        model = COALESCE(excluded.model, web_search_capabilities.model),
        host = COALESCE(excluded.host, web_search_capabilities.host)`).run(
      scopeHash, Date.now(), scope?.route ?? null, scope?.protocol ?? null, scope?.tool_type ?? null,
      scope?.model ?? null, scope?.host ?? null
    );
    this.db.prepare(`DELETE FROM web_search_capabilities WHERE scope_hash IN (
      SELECT scope_hash FROM web_search_capabilities ORDER BY observed_at DESC, scope_hash LIMIT -1 OFFSET 8192
    )`).run();
  }

  /** Bounded view for the health page; never exposes the scope hash or its preimage. */
  remembered(limit = 10): RememberedWebSearchSummary {
    const stats = this.db.prepare(
      "SELECT COUNT(*) AS count, MAX(observed_at) AS latest FROM web_search_capabilities"
    ).get() as { count: number | bigint; latest: number | bigint | null };
    const rows = this.db.prepare(`SELECT route, protocol, tool_type, model, host, observed_at
      FROM web_search_capabilities ORDER BY observed_at DESC, scope_hash LIMIT ?`)
      .all(Math.max(0, Math.floor(limit))) as Array<{
        route: string | null; protocol: string | null; tool_type: string | null;
        model: string | null; host: string | null; observed_at: number | bigint;
      }>;
    const iso = (value: number | bigint) => new Date(Number(value)).toISOString();
    return {
      count: Number(stats.count),
      latest_observed_at: stats.latest === null ? null : iso(stats.latest),
      entries: rows.map(row => ({
        route: row.route, protocol: row.protocol, tool_type: row.tool_type,
        model: row.model, host: row.host, observed_at: iso(row.observed_at)
      }))
    };
  }

  /** Clears persisted unsupported evidence and in-process positive probes; returns removed rows. */
  clearRemembered(): number {
    const result = this.db.prepare("DELETE FROM web_search_capabilities").run();
    this.supported.clear();
    return Number(result.changes);
  }
}

export function webSearchScopeHash(parts: readonly unknown[]): string {
  // Older evidence may have merged accounts whose forwarded credential aliases were omitted.
  return createHash("sha256").update(JSON.stringify(["web-search-v3", ...parts])).digest("hex");
}

const SEARCH_TYPE = String.raw`\bweb[_ -]search(?:_preview)?(?:_\d{8}|_\d{4}_\d{2}_\d{2})?\b`;
const SEARCH_REJECTION = new RegExp([
  String.raw`\b(?:unsupported|does not support|doesn't support)\s+(?:(?:the|this)\s+)?(?:(?:server\s+)?tool(?:\s+type)?\s*:?\s*)?['"]?` + SEARCH_TYPE
    + String.raw`['"]?(?:\s+tool)?(?=\s*(?:$|[.!?](?:\s|$)|[,;]|(?:for|on|with|in|by)\b))`,
  SEARCH_TYPE + String.raw`['"]?(?:\s+\(type\s+[^()]+\))?(?:\s+tool)?\s+(?:(?:is\s+)?(?:not supported|unsupported)|cannot run on this upstream|(?:is\s+)?not available (?:for|on|with) (?:this |the )?model)\b`
].join("|"));

export function isUnsupportedWebSearchError(status: number, error: unknown): boolean {
  if (![400, 422, 501].includes(status) || !isRecord(error)) return false;
  const detail = isRecord(error.error) ? error.error : error;
  if (typeof detail.message !== "string") return false;
  const message = detail.message.toLowerCase();
  const param = typeof detail.param === "string" ? detail.param.trim() : "";
  if (param && !/^tools(?:(?:\[\d+\]|\.\d+)(?:\.type)?)?$/.test(param)) return false;
  const classification = [detail.code, detail.type, message].filter(value => typeof value === "string").join(" ").toLowerCase();
  if (/unauthori[sz]ed|authenticat|api.?key|permission|quota|rate.limit|billing|credit|parameter|argument|options?\b|allowed_domains|blocked_domains|user_location|search_context_size|max_uses|external_web_access/.test(classification)) return false;
  return SEARCH_REJECTION.test(message);
}
