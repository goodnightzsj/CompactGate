import { createHmac, hash, randomBytes } from "node:crypto";
import { hasNestedClaudeRoutes } from "../shared/claude-route-shape.js";
import { explicitRouteCredentialPatch, normalizeRouteUrl, publicRouteUrl, sameRouteUrlCredentials } from "../shared/route-url.js";
import type {
  CompactGateConfig,
  CompactGateRuntimeConfig,
  ConfigProfileScope,
  PublicRouteUrlPreset,
  RouteUrlPreset,
  RouteUrlPresetKind,
  UpstreamConfig
} from "../shared/types.js";
import {
  ConfigError,
  isRecord,
  isValidBaseUrl,
  readChild,
  readNumber,
  readRouteUrl,
  readString,
  safeHost
} from "./config-internals.js";

const ROUTE_URL_PRESET_KINDS: RouteUrlPresetKind[] = [
  "codex_primary",
  "codex_compact",
  "claude_primary",
  "claude_compact"
];
const MAX_ROUTE_URL_PRESETS_PER_KIND = 24;
const routeUrlIdentityKey = randomBytes(32);
export type ConfigMergeMode = "load" | "replace" | "patch";

export function routeUrlIdentity(value: string): string {
  return createHmac("sha256", routeUrlIdentityKey).update(normalizeRouteUrl(value)).digest("base64url");
}

type RouteUrlPresetEntry = Pick<RouteUrlPreset, "kind" | "base_url" | "api_key" | "api_key_env">;
type RouteConfigWithCredentialPreset = {
  base_url?: unknown;
  api_key?: unknown;
  api_key_env?: unknown;
  api_keys?: unknown;
  credential_preset_id?: unknown;
};

export function isRouteUrlPresetKind(value: string): value is RouteUrlPresetKind {
  return ROUTE_URL_PRESET_KINDS.includes(value as RouteUrlPresetKind);
}

export function routeUrlEntriesFromRuntime(config: CompactGateRuntimeConfig): RouteUrlPresetEntry[] {
  return [
    ...routeUrlEntriesFromProfileRuntime(config, "codex"),
    ...routeUrlEntriesFromProfileRuntime(config, "claude")
  ];
}

export function routeUrlEntriesFromProfileRuntime(
  runtime: CompactGateRuntimeConfig,
  scope: ConfigProfileScope
): RouteUrlPresetEntry[] {
  const routes = scope === "codex" ? runtime : runtime.claude;
  const entries: RouteUrlPresetEntry[] = [];
  // OAuth credentials belong to the connection store, not manual URL presets.
  if (!routes.primary.oauth_account_id) entries.push(routeUrlEntry(`${scope}_primary`, routes.primary));
  if (!routes.compact.oauth_account_id && !(routes.compact.upstream_mode === "primary" && routes.primary.oauth_account_id)) {
    entries.push(routeUrlEntry(`${scope}_compact`, routes.compact));
  }
  return entries;
}

export function publicRouteUrlPreset(preset: RouteUrlPreset): PublicRouteUrlPreset {
  return {
    id: publicRouteUrlPresetId(preset),
    kind: preset.kind,
    base_url: publicRouteUrl(preset.base_url),
    base_url_identity: routeUrlIdentity(preset.base_url),
    api_key_env: preset.api_key_env,
    stored_api_key: directApiKeyConfigured(preset.api_key),
    api_key_configured: directApiKeyConfigured(preset.api_key) || envApiKeyConfigured(preset.api_key_env),
    host: preset.host,
    created_at: preset.created_at,
    updated_at: preset.updated_at,
    usage_count: preset.usage_count
  };
}

export function publicRouteUrlPresetId(preset: RouteUrlPreset): string {
  // Legacy IDs retained their original URL slug even after the URL was edited.
  const generated = new RegExp(`^${preset.kind}-[a-z0-9-]{1,48}-[a-f0-9]{8}(?:-\\d+)?$`);
  const safeId = createRouteUrlPresetId(preset.kind, preset.base_url);
  const suffix = preset.id.slice(safeId.length);
  return generated.test(preset.id) && preset.id !== safeId &&
    !(preset.id.startsWith(safeId) && /^-\d+$/.test(suffix)) ? routeUrlPresetAlias(preset) : preset.id;
}

function routeUrlPresetAlias(preset: Pick<RouteUrlPreset, "id" | "kind">): string {
  return `preset-${createHmac("sha256", routeUrlIdentityKey).update(`${preset.kind}:${preset.id}`).digest("base64url")}`;
}

function findRouteUrlPreset(presets: RouteUrlPreset[], kind: RouteUrlPresetKind, id: unknown): RouteUrlPreset | undefined {
  const matches = presets.filter(preset => preset.kind === kind &&
    (preset.id === id || routeUrlPresetAlias(preset) === id));
  if (matches.length > 1) throw new ConfigError(`${kind}.credential_preset_id is ambiguous.`);
  return matches[0];
}

export function applyRouteUrlCredentialPresetBindings(
  config: CompactGateConfig,
  patch: unknown
): unknown {
  if (!isRecord(patch)) {
    return patch;
  }

  return {
    ...patch,
    primary: applyCredentialPresetToRoutePatch(config, "codex_primary", readChild(patch.primary)),
    compact: applyCredentialPresetToRoutePatch(config, "codex_compact", readChild(patch.compact)),
    claude: applyClaudeCredentialPresetPatch(config, readChild(patch.claude))
  };
}

export function withRecordedRouteUrlPresets(
  config: CompactGateConfig,
  entries: RouteUrlPresetEntry[],
  previousEntries?: RouteUrlPresetEntry[],
  patch?: unknown
): CompactGateConfig {
  if (entries.length === 0) {
    return {
      ...config,
      route_url_presets: normalizeRouteUrlPresets((config.route_url_presets ?? []).map(cloneRouteUrlPreset))
    };
  }

  const now = new Date().toISOString();
  const presets = (config.route_url_presets ?? []).map(cloneRouteUrlPreset);
  const seen = new Set<string>();

  for (const entry of entries) {
    const kind = entry.kind;
    const baseUrl = entry.base_url.trim();
    if (!baseUrl) {
      continue;
    }
    const apiKey = entry.api_key.trim();
    const apiKeyEnv = entry.api_key_env.trim();

    if (!isRouteUrlPresetKind(kind)) {
      throw new ConfigError("route_url_presets.kind must be a known route URL preset kind.");
    }

    if (!isValidBaseUrl(baseUrl)) {
      throw new ConfigError(`route_url_presets.${kind}.base_url must be a valid http or https URL.`);
    }

    const key = routeUrlPresetKey(kind, baseUrl);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const existing = presets.find((preset) => routeUrlPresetKey(preset.kind, preset.base_url) === key);
    if (existing) {
      existing.base_url = baseUrl;
      const previous = previousEntries?.find(route => route.kind === kind);
      const routes = kind.startsWith("claude_") ? readChild(readChild(patch).claude) : readChild(patch);
      const profileDraft = previousEntries === undefined && patch !== undefined;
      const routePatch = profileDraft && kind.startsWith("claude_") && !hasNestedClaudeRoutes(routes) ? routes
        : readChild(routes[kind.endsWith("_primary") ? "primary" : "compact"]);
      const presetId = readString(routePatch.credential_preset_id, "");
      const selected = Boolean(presetId && findRouteUrlPreset(presets, kind, presetId) === existing);
      // A profile draft snapshots the whole scope, but only its explicit credential edits belong in an existing preset.
      // Typing another saved URL also does not select it or authorize copying the old connection's secret into its history.
      if (profileDraft || (previous && normalizeRouteUrl(previous.base_url) !== normalizeRouteUrl(baseUrl) && !selected)) {
        Object.assign(existing, explicitRouteCredentialPatch(entry, routePatch));
      } else if (!previous || !sameRouteUrlCredentials(previous, entry)) {
        existing.api_key = apiKey;
        existing.api_key_env = apiKeyEnv;
      } else if (selected) {
        Object.assign(existing, explicitRouteCredentialPatch(entry, routePatch));
      }
      existing.host = safeHost(baseUrl);
      existing.updated_at = now;
      existing.usage_count += 1;
      presets.splice(presets.indexOf(existing), 1);
      presets.push(existing);
      continue;
    }

    const baseId = createRouteUrlPresetId(kind, baseUrl);
    let id = baseId;
    for (let suffix = 2; presets.some(preset => preset.kind === kind && preset.id === id); suffix += 1) {
      id = `${baseId}-${suffix}`;
    }
    presets.push({
      id,
      kind,
      base_url: baseUrl,
      api_key: apiKey,
      api_key_env: apiKeyEnv,
      host: safeHost(baseUrl),
      created_at: now,
      updated_at: now,
      usage_count: 1
    });
  }

  return {
    ...config,
    route_url_presets: normalizeRouteUrlPresets(presets)
  };
}

export function mergeRouteUrlPresets(
  baseValue: RouteUrlPreset[] | undefined,
  patchValue: unknown,
  mode: ConfigMergeMode
): RouteUrlPreset[] {
  const source = Array.isArray(patchValue) ? patchValue : baseValue ?? [];
  // Only when the patch supplies the list: an omitted credential then means
  // "unchanged", the same rule the rest of the merge layer follows. Reading it
  // as the empty string wiped every stored key the patch did not restate — and
  // the public config never returns them, so a client cannot restate them.
  // `importConfig` merges against DEFAULT_CONFIG, so a real import still
  // replaces the list outright.
  const baseline = Array.isArray(patchValue) ? baseValue ?? [] : null;
  return normalizeRouteUrlPresets(
    source
      .map((value) => readRouteUrlPreset(value, baseline, mode !== "patch"))
      .filter((preset): preset is RouteUrlPreset => preset !== null),
    mode
  );
}

export function cloneRouteUrlPreset(preset: RouteUrlPreset): RouteUrlPreset {
  return { ...preset };
}

function routeUrlEntry(
  kind: RouteUrlPresetKind,
  config: UpstreamConfig
): RouteUrlPresetEntry {
  return {
    kind,
    base_url: config.base_url,
    api_key: config.api_key,
    api_key_env: config.api_key_env
  };
}

function applyClaudeCredentialPresetPatch(
  config: CompactGateConfig,
  patch: Record<string, unknown>
): Record<string, unknown> {
  if (Object.keys(patch).length === 0) {
    return patch;
  }

  return {
    ...patch,
    primary: applyCredentialPresetToRoutePatch(config, "claude_primary", readChild(patch.primary)),
    compact: applyCredentialPresetToRoutePatch(config, "claude_compact", readChild(patch.compact))
  };
}

function applyCredentialPresetToRoutePatch(
  config: CompactGateConfig,
  kind: RouteUrlPresetKind,
  patch: RouteConfigWithCredentialPreset
): Record<string, unknown> {
  const routes = kind.startsWith("claude_") ? config.claude : config;
  const current = kind.endsWith("_primary") ? routes.primary : routes.compact;
  // The public representation of an absent pool is null; only [] clears an existing pool.
  if (patch.api_keys === null && !current.api_keys?.length) patch = { ...patch, api_keys: undefined };
  const presetId = readString(patch.credential_preset_id, "");
  if (!presetId) {
    return patch as Record<string, unknown>;
  }

  const preset = findRouteUrlPreset(config.route_url_presets ?? [], kind, presetId);
  if (!preset) {
    throw new ConfigError(`${kind}.credential_preset_id must reference a saved URL preset.`);
  }

  const patchBaseUrl = readRouteUrl(patch.base_url, preset.base_url);
  if (patchBaseUrl && normalizeRouteUrl(patchBaseUrl) !== normalizeRouteUrl(preset.base_url)) {
    throw new ConfigError(`${kind}.credential_preset_id must match the selected base_url.`);
  }

  const changesTarget = normalizeRouteUrl(current.base_url) !== normalizeRouteUrl(preset.base_url);

  return {
    ...patch,
    // A URL preset owns only its direct credential; old pool handles must not cross targets.
    ...(changesTarget ? { api_keys: Array.isArray(patch.api_keys)
      ? patch.api_keys.filter(entry => !isRecord(entry) || Object.hasOwn(entry, "api_key"))
      : patch.api_keys === undefined ? [] : patch.api_keys } : {}),
    base_url: patchBaseUrl || preset.base_url,
    ...(!Object.hasOwn(patch, "api_key") ? { api_key: preset.api_key } : {}),
    ...(!Object.hasOwn(patch, "api_key_env") ? { api_key_env: preset.api_key_env } : {})
  };
}

function readRouteUrlPreset(
  value: unknown,
  baseline: RouteUrlPreset[] | null,
  strict: boolean
): RouteUrlPreset | null {
  if (!isRecord(value)) {
    return rejectRouteUrlPreset("route_url_presets entries must be JSON objects.", strict);
  }

  const kind = readString(value.kind, "");
  if (!isRouteUrlPresetKind(kind)) {
    return rejectRouteUrlPreset("route_url_presets.kind must be a known route URL preset kind.", strict);
  }

  const owner = findRouteUrlPreset(baseline ?? [], kind, value.id);
  const baseUrl = readRouteUrl(value.base_url, owner?.base_url ?? "");
  if (!baseUrl || !isValidBaseUrl(baseUrl)) {
    return rejectRouteUrlPreset(
      `route_url_presets.${kind}.base_url must be a valid http or https URL.`,
      strict
    );
  }

  const createdAt = readString(value.created_at, new Date(0).toISOString());
  const updatedAt = readString(value.updated_at, createdAt);
  const usageCount = readNumber(value.usage_count, 1);
  const id = owner?.id ?? readString(value.id, createRouteUrlPresetId(kind, baseUrl));
  // Empty IDs mean "no credential binding" to both the form and the patch reader.
  if (!id) throw new ConfigError("route_url_presets.id must not be empty.");
  // Inherit a credential only from a baseline entry that is the same route *and*
  // the same URL. Matching on the id alone was wrong in both directions: an
  // omitted id is derived from the URL text, so a trailing slash produced a
  // different id and silently kept the wipe, while a restated id paired with a
  // changed base_url would have moved the stored secret onto a new host.
  const existing = baseline?.find((preset) =>
    preset.kind === kind &&
    normalizeRouteUrl(preset.base_url) === normalizeRouteUrl(baseUrl)) ?? null;

  return {
    id,
    kind,
    base_url: baseUrl,
    api_key: Object.hasOwn(value, "api_key")
      ? readString(value.api_key, "")
      : existing?.api_key ?? "",
    api_key_env: Object.hasOwn(value, "api_key_env")
      ? readString(value.api_key_env, "")
      : existing?.api_key_env ?? "",
    host: safeHost(baseUrl),
    created_at: createdAt,
    updated_at: updatedAt,
    usage_count: Number.isInteger(usageCount) && usageCount > 0 ? usageCount : 1
  };
}

function rejectRouteUrlPreset(message: string, strict: boolean): null {
  // Tolerated on the patch path, rejected on import: an import replaces the whole
  // file and its preview already counted the presets, so a silent drop returns
  // 200 while persisting fewer credentials than the user was shown.
  if (strict) {
    throw new ConfigError(message);
  }

  return null;
}

function comparePresetDates(left: string, right: string): number {
  const a = Date.parse(left);
  const b = Date.parse(right);
  // Legacy unparseable labels stay in their original spelling, below all dated entries.
  if (Number.isNaN(a)) return Number.isNaN(b) ? right.localeCompare(left) : 1;
  return Number.isNaN(b) ? -1 : b - a;
}

function normalizeRouteUrlPresets(presets: RouteUrlPreset[], mode: ConfigMergeMode = "patch"): RouteUrlPreset[] {
  const countsByKind = new Map<RouteUrlPresetKind, number>();
  const seen = new Set<string>();
  const normalized: RouteUrlPreset[] = [];

  // On equal timestamps automatic recording prefers the last entry; imports retain file order.
  if (mode === "patch") presets.reverse();
  presets.sort((a, b) => ROUTE_URL_PRESET_KINDS.indexOf(a.kind) - ROUTE_URL_PRESET_KINDS.indexOf(b.kind) ||
    comparePresetDates(a.updated_at, b.updated_at));
  for (const preset of presets) {
    const key = routeUrlPresetKey(preset.kind, preset.base_url);
    if (seen.has(key)) {
      if (mode === "replace") throw new ConfigError(`${preset.kind} URL presets must have unique URLs.`);
      continue;
    }

    const count = countsByKind.get(preset.kind) ?? 0;
    if (count >= MAX_ROUTE_URL_PRESETS_PER_KIND) {
      if (mode === "replace") throw new ConfigError(`${preset.kind} must contain at most ${MAX_ROUTE_URL_PRESETS_PER_KIND} URL presets.`);
      continue;
    }

    seen.add(key);
    countsByKind.set(preset.kind, count + 1);
    normalized.push(preset);
  }

  // Lossless snapshots round-trip in file order. Legacy lists needing eviction used
  // the last listed item on timestamp ties; the stable sort above preserved those ties.
  if (mode === "load" && normalized.length !== presets.length) return normalizeRouteUrlPresets(presets, "patch");
  return normalized;
}

function createRouteUrlPresetId(kind: RouteUrlPresetKind, baseUrl: string): string {
  return routeUrlPresetId(kind, baseUrl, publicRouteUrl(baseUrl));
}

function routeUrlPresetId(kind: RouteUrlPresetKind, baseUrl: string, visibleUrl: string): string {
  const slug = visibleUrl
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "url";
  return `${kind}-${slug}-${hash("sha1", baseUrl, "hex").slice(0, 8)}`;
}

function routeUrlPresetKey(kind: RouteUrlPresetKind, baseUrl: string): string {
  return `${kind}:${normalizeRouteUrl(baseUrl)}`;
}

function directApiKeyConfigured(value: string): boolean {
  return value.trim().length > 0;
}

function envApiKeyConfigured(value: string): boolean {
  const envName = value.trim();
  return envName.length > 0 && typeof process.env[envName] === "string" && process.env[envName].length > 0;
}
