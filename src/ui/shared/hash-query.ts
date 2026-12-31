/** Page name of a location hash, e.g. `#logs?route=claude` -> `logs`. */
export function hashPage(hash: string): string {
  return hash.replace(/^#/, "").split("?")[0];
}

/** Query string of a location hash, or null when the hash carries none. */
export function hashQuery(hash: string): URLSearchParams | null {
  const start = hash.indexOf("?");
  return start < 0 ? null : new URLSearchParams(hash.slice(start + 1));
}
