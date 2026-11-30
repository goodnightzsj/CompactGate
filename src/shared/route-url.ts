import type { UpstreamConfig } from "./types.js";

export function sameRouteUrlCredentials(
  left: Pick<UpstreamConfig, "base_url" | "api_key" | "api_key_env">,
  right: Pick<UpstreamConfig, "base_url" | "api_key" | "api_key_env">
): boolean {
  return normalizeRouteUrl(left.base_url) === normalizeRouteUrl(right.base_url) &&
    left.api_key.trim() === right.api_key.trim() && left.api_key_env.trim() === right.api_key_env.trim();
}

export function explicitRouteCredentialPatch(
  route: Pick<UpstreamConfig, "api_key" | "api_key_env">,
  patch: { api_key?: unknown; api_key_env?: unknown }
): Partial<Pick<UpstreamConfig, "api_key" | "api_key_env">> {
  const edits: Partial<Pick<UpstreamConfig, "api_key" | "api_key_env">> = {};
  for (const field of ["api_key", "api_key_env"] as const) {
    const value = patch[field];
    // A later profile switch can supersede the submitted route edit.
    if (typeof value === "string" && value.trim() === route[field].trim()) edits[field] = value.trim();
  }
  return edits;
}

export function normalizeRouteUrl(value: string): string {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    // Queries are sent upstream verbatim; only the API path ignores trailing slashes.
    url.pathname = url.pathname.replace(/\/+$/, "");
    url.hash = "";
    return url.toString();
  } catch {
    return trimmed;
  }
}

const REDACTED = "[redacted]";
const SENSITIVE_QUERY_KEYS = new Set([
  "api_key", "api-key", "apikey", "access_token", "access-token", "token",
  "client_secret", "client-secret", "authorization", "auth", "signature", "sig"
]);

export function redactRouteUrl(url: URL): URL {
  const next = new URL(url);
  if (next.username) next.username = REDACTED;
  if (next.password) next.password = REDACTED;
  const entries = [...next.searchParams];
  if (entries.some(([name]) => SENSITIVE_QUERY_KEYS.has(name.toLowerCase()))) {
    next.search = "";
    for (const [name, value] of entries) {
      next.searchParams.append(name, SENSITIVE_QUERY_KEYS.has(name.toLowerCase()) ? REDACTED : value);
    }
  }
  return next;
}

export function publicRouteUrl(value: string): string {
  const url = parseRouteUrl(value);
  if (!url) return value;
  const redacted = redactRouteUrl(url);
  return redacted.href === url.href ? value : redacted.href;
}

export function hasRedactedRouteUrl(value: string): boolean {
  const url = parseRouteUrl(value);
  return Boolean(url && (url.username === "%5Bredacted%5D" || url.password === "%5Bredacted%5D" ||
    [...url.searchParams].some(([name, entry]) => SENSITIVE_QUERY_KEYS.has(name.toLowerCase()) && entry === REDACTED)));
}

// Resolve only against the caller's known owner, never a global match by visible URL.
export function restoreRouteUrl(value: string, stored: string): string | null {
  const trimmed = value.trim();
  if (trimmed === publicRouteUrl(stored)) return stored;
  return hasRedactedRouteUrl(trimmed) ? null : trimmed;
}

function parseRouteUrl(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}
