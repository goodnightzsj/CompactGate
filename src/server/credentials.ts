import type {
  CompactGateConfig,
  CredentialScope,
  CredentialSource,
  OAuthAccountStatus,
  PublicCredentialState,
  UpstreamApiKey,
  UpstreamConfig
} from "../shared/types.js";
import { DIRECT_API_KEY_ID } from "../shared/api-key-priority.js";
export { DIRECT_API_KEY_ID } from "../shared/api-key-priority.js";

export const UPSTREAM_ACCOUNT_HEADERS = [
  "authorization", "api-key", "x-api-key", "anthropic-api-key", "x-anthropic-api-key", "x-goog-api-key",
  "cookie", "openai-organization", "openai-project", "chatgpt-account-id", "x-goog-user-project"
];

/** Project only the effective upstream identity; OAuth callers supply the stable account separately. */
export function upstreamResourceHeaderIdentity(
  headers: Record<string, string>, sensitiveHeaderNames: readonly string[], oauth = false
): [string, string][] {
  const names = new Set([...UPSTREAM_ACCOUNT_HEADERS, ...sensitiveHeaderNames.map(name => name.toLowerCase())]);
  return Object.entries(headers)
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .filter(([name]) => names.has(name) && !(oauth && name === "authorization"))
    .sort(([left], [right]) => left.localeCompare(right));
}

export interface ResolvedCredential {
  apiKey: string | null;
  apiKeyConfigured: boolean;
  apiKeySource: CredentialSource;
  activeApiKeyEnv: string | null;
  activeCredentialScope: CredentialScope;
  oauthAccountId?: string;
}

/** Minimal OAuth lookup the public credential summary needs; `OAuthStore` satisfies it. */
export interface OAuthStatusLookup {
  status(accountId: string): OAuthAccountStatus;
}

/**
 * Public credential summary shared by `/api/health` and the public config view.
 * Only the tail of the stored key is exposed; an OAuth route counts as
 * configured while its account is connected or expired.
 */
export function publicCredentialState(
  upstream: UpstreamConfig,
  credential: ResolvedCredential,
  oauth?: OAuthStatusLookup
): PublicCredentialState {
  const oauthAccountId = credential.oauthAccountId;
  const oauthStatus = oauthAccountId ? oauth?.status(oauthAccountId) ?? "missing" : undefined;
  return {
    api_key_env: upstream.api_key_env,
    stored_api_key: upstream.api_key.trim().length > 0,
    stored_api_key_tail: upstream.api_key.trim().slice(-4),
    api_key_configured: oauthStatus !== undefined
      ? ["connected", "expired"].includes(oauthStatus)
      : credential.apiKeyConfigured,
    api_key_source: credential.apiKeySource,
    active_api_key_env: credential.activeApiKeyEnv,
    active_credential_scope: credential.activeCredentialScope,
    ...(upstream.oauth_account_id ? { oauth_account_id: upstream.oauth_account_id } : {}),
    ...(oauthStatus !== undefined ? { oauth_status: oauthStatus } : {})
  };
}

/** Escape delimiters and UTF-16 surrogates without collapsing them during domain hashing. */
export function credentialCandidateId(profileId: string | null, keyId: string | null): string {
  const escape = (value: string) => value.replace(/[%#:\uD800-\uDFFF]/g,
    char => `%${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const profile = profileId === null ? "" : escape(profileId);
  // The direct key keeps the legacy profile identity regardless of backup count.
  return keyId === null || keyId === DIRECT_API_KEY_ID ? profile : `${profile}#${escape(keyId)}`;
}

/**
 * The schedulable entries, highest priority first. Ties keep the direct
 * `api_key` first, then the configured pool order.
 *
 * The direct key is a pool member, not a fallback the pool shadows: adding a
 * second credential in the Studio used to *replace* the one already configured,
 * because every scheduler read the explicit pool and stopped there. It leads
 * within the default priority because `fill_first` means "burn the first
 * before the next". Changing priority never changes a key's stable identity.
 *
 * An absent or empty `api_keys` is still just the single key, and it stays
 * unmaterialized in the file so a legacy config cannot lose its stored key.
 */
export function enabledApiKeyPool(route: UpstreamConfig): UpstreamApiKey[] {
  if (route.oauth_account_id) return [];
  const direct = route.api_key.trim();
  const stored = (route.api_keys ?? []).filter(
    (key) => key.enabled && key.api_key.trim().length > 0
  );
  const entries = direct.length > 0
    ? [{ id: DIRECT_API_KEY_ID, label: "", api_key: direct, enabled: true, priority: route.api_key_priority ?? 0 }, ...stored]
    : stored;
  return entries.sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0));
}

export function resolveRouteCredential(
  route: CredentialScope,
  config: CompactGateConfig
): ResolvedCredential {
  const activeCredentialScope =
    route === "compact" && config.compact.upstream_mode === "primary"
      ? "primary"
      : route === "claude_compact" && config.claude.compact.upstream_mode === "primary"
        ? "claude_primary"
        : route;
  return resolveUpstreamCredential(activeCredentialScope, configForCredentialScope(activeCredentialScope, config));
}

export function resolveUpstreamCredential(
  activeCredentialScope: CredentialScope,
  activeConfig: UpstreamConfig
): ResolvedCredential {
  if (activeConfig.oauth_account_id) {
    return {
      apiKey: null, apiKeyConfigured: true, apiKeySource: "oauth",
      activeApiKeyEnv: null, activeCredentialScope,
      oauthAccountId: activeConfig.oauth_account_id
    };
  }
  // Outside the failover scheduler (compact routing, health, model probes) a
  // pool is served by its highest-priority enabled key (direct wins ties).
  // Per-request rotation lives in the candidate
  // list, not here — this function must stay pure: the failover signatures hash
  // its output on every preview.
  const poolKey = enabledApiKeyPool(activeConfig)[0];
  const directApiKey = poolKey ? poolKey.api_key.trim() : "";

  if (directApiKey.length > 0) {
    return {
      apiKey: directApiKey,
      apiKeyConfigured: true,
      apiKeySource: "config",
      activeApiKeyEnv: null,
      activeCredentialScope
    };
  }

  const envName = activeConfig.api_key_env.trim();
  const envApiKey = envName.length > 0 ? process.env[envName] : undefined;
  if (typeof envApiKey === "string" && envApiKey.length > 0) {
    return {
      apiKey: envApiKey,
      apiKeyConfigured: true,
      apiKeySource: "env",
      activeApiKeyEnv: envName,
      activeCredentialScope
    };
  }

  return {
    apiKey: null,
    apiKeyConfigured: false,
    apiKeySource: "missing",
    activeApiKeyEnv: envName.length > 0 ? envName : null,
    activeCredentialScope
  };
}

function configForCredentialScope(
  scope: CredentialScope,
  config: CompactGateConfig
): UpstreamConfig {
  switch (scope) {
    case "primary":
      return config.primary;
    case "compact":
      return config.compact;
    case "claude_compact":
      return config.claude.compact;
    case "claude":
    case "claude_primary":
      return config.claude.primary;
  }
}
