import { createHmac, randomBytes } from "node:crypto";
import type {
  CompactGateConfig,
  ConfigProfileScope,
  PublicConfig,
  PublicConfigProfile,
  PublicUpstreamConfig,
  SavedConfigProfile,
  UpstreamConfig
} from "../shared/types.js";
import {
  getProfileScopeState,
  profileConfigToRuntime
} from "./config-profile-scope.js";
import { enabledApiKeyPool, resolveRouteCredential, type ResolvedCredential } from "./credentials.js";
import { publicRouteUrlPreset, routeUrlIdentity } from "./config-route-presets.js";
import { modelAccessSummary } from "../shared/model-access.js";
import { publicRouteUrl } from "../shared/route-url.js";
import { safeHost } from "./config-internals.js";
import type { OAuthStore } from "./oauth-store.js";

// A keyed, process-local equality token, not a reusable digest of a credential.
// Invalidate catalogues on restart without exposing secrets or storing copies.
const modelSourceKey = randomBytes(32);

export function buildPublicConfig({
  config,
  configPath,
  lastSavedAt,
  revision,
  oauth
}: {
  config: CompactGateConfig;
  configPath: string;
  lastSavedAt: string | null;
  revision: string;
  oauth?: OAuthStore;
}): PublicConfig {
  const codexProfileScope = publicProfileScope(config, "codex");
  const claudeProfileScope = publicProfileScope(config, "claude");

  return {
    primary: {
      ...publicUpstream(config.primary, resolveRouteCredential("primary", config), oauth),
      model_override: config.primary.model_override ?? "",
      reasoning_effort: config.primary.reasoning_effort,
      state_domain_id: config.primary.state_domain_id,
      key_strategy: config.primary.key_strategy ?? "fill_first",
      rotation_opt_out: config.primary.rotation_opt_out === true,
      sticky_reserve_seconds: config.primary.sticky_reserve_seconds ?? 0
    },
    compact: {
      ...publicUpstream(config.compact, resolveRouteCredential("compact", config), oauth),
      upstream_mode: config.compact.upstream_mode,
      model_mode: config.compact.model_mode,
      model_template: config.compact.model_template,
      model_override: config.compact.model_override
    },
    claude: {
      primary: {
        ...publicUpstream(config.claude.primary, resolveRouteCredential("claude_primary", config), oauth),
        model_override: config.claude.primary.model_override,
        key_strategy: config.claude.primary.key_strategy ?? "fill_first",
        rotation_opt_out: config.claude.primary.rotation_opt_out === true,
        sticky_reserve_seconds: config.claude.primary.sticky_reserve_seconds ?? 0
      },
      compact: {
        ...publicUpstream(config.claude.compact, resolveRouteCredential("claude_compact", config), oauth),
        upstream_mode: config.claude.compact.upstream_mode,
        model_override: config.claude.compact.model_override
      },
      model_map: { ...config.claude.model_map },
      scene_map: structuredClone(config.claude.scene_map),
      long_context_bytes: config.claude.long_context_bytes
    },
    listen: config.listen,
    timeouts: config.timeouts,
    logging: config.logging,
    primary_failover: { ...config.primary_failover },
    ...(config.web_search_fallback ? { web_search_fallback: structuredClone(config.web_search_fallback) } : {}),
    profiles: codexProfileScope.profiles,
    active_profile_id: codexProfileScope.active_profile_id,
    profile_scopes: {
      codex: codexProfileScope,
      claude: claudeProfileScope
    },
    route_url_presets: (config.route_url_presets ?? []).map(publicRouteUrlPreset),
    config_path: configPath,
    last_saved_at: lastSavedAt,
    revision
  };
}

function publicProfileScope(
  config: CompactGateConfig,
  scope: ConfigProfileScope
): PublicConfig["profile_scopes"]["codex"] {
  const state = getProfileScopeState(config, scope);
  return {
    profiles: state.profiles.map((profile) => toPublicProfile(profile, scope)),
    active_profile_id: state.active_profile_id
  };
}

function toPublicProfile(
  profile: SavedConfigProfile,
  scope: ConfigProfileScope
): PublicConfigProfile {
  const runtime = profileConfigToRuntime(profile.config);
  const codexProfile = scope === "codex";
  const routes = codexProfile ? runtime : runtime.claude;
  const storedApiKeys = [routes.primary, routes.compact].flatMap(route =>
    [route.api_key, ...(route.api_keys ?? []).map(entry => entry.api_key)]);

  return {
    id: profile.id,
    scope,
    name: profile.name,
    created_at: profile.created_at,
    updated_at: profile.updated_at,
    primary_base_url: codexProfile ? publicRouteUrl(runtime.primary.base_url) : null,
    primary_state_domain_id: codexProfile ? runtime.primary.state_domain_id : null,
    // Codex profiles override the client's reasoning effort, so the card has to
    // be able to show which one this profile pins.
    primary_reasoning_effort: codexProfile ? runtime.primary.reasoning_effort : null,
    compact_base_url: codexProfile ? publicRouteUrl(runtime.compact.base_url) : null,
    claude_primary_base_url: codexProfile ? null : publicRouteUrl(runtime.claude.primary.base_url),
    claude_compact_base_url: codexProfile ? null : publicRouteUrl(runtime.claude.compact.base_url),
    primary_host: codexProfile ? safeHost(runtime.primary.base_url) : null,
    compact_host: codexProfile ? safeHost(runtime.compact.base_url) : null,
    claude_primary_host: codexProfile ? null : safeHost(runtime.claude.primary.base_url),
    claude_compact_host: codexProfile ? null : safeHost(runtime.claude.compact.base_url),
    claude_primary_model_override: codexProfile ? null : runtime.claude.primary.model_override,
    claude_compact_model_override: codexProfile ? null : runtime.claude.compact.model_override,
    claude_model_map: codexProfile ? null : { ...runtime.claude.model_map },
    compact_upstream_mode: codexProfile ? runtime.compact.upstream_mode : null,
    claude_compact_upstream_mode: codexProfile ? null : runtime.claude.compact.upstream_mode,
    primary_upstream_protocol: codexProfile ? runtime.primary.upstream_protocol : null,
    compact_upstream_protocol: codexProfile ? runtime.compact.upstream_protocol : null,
    claude_primary_upstream_protocol: codexProfile ? null : runtime.claude.primary.upstream_protocol,
    claude_compact_upstream_protocol: codexProfile ? null : runtime.claude.compact.upstream_protocol,
    stored_api_key_count: storedApiKeys.filter(directApiKeyConfigured).length,
    ...(codexProfile
      ? {
          ...(runtime.primary.model_access ? { primary_model_access: modelAccessSummary(runtime.primary.model_access) } : {}),
          ...(runtime.compact.model_access ? { compact_model_access: modelAccessSummary(runtime.compact.model_access) } : {})
        }
      : {
          ...(runtime.claude.primary.model_access ? { claude_primary_model_access: modelAccessSummary(runtime.claude.primary.model_access) } : {}),
          ...(runtime.claude.compact.model_access ? { claude_compact_model_access: modelAccessSummary(runtime.claude.compact.model_access) } : {})
        }),
    ...(routes.primary.oauth_account_id ? {
      oauth_account_id: routes.primary.oauth_account_id
    } : {}),
    ...(routes.compact.oauth_account_id ? {
      compact_oauth_account_id: routes.compact.oauth_account_id
    } : {})
  };
}

function directApiKeyConfigured(value: string): boolean {
  return value.trim().length > 0;
}

function publicUpstream(
  upstream: UpstreamConfig,
  credential: ResolvedCredential,
  oauth?: OAuthStore
): Omit<PublicUpstreamConfig, "model_override"> {
  const proxy = URL.parse(upstream.proxy_url);
  return {
    model_source_revision: createHmac("sha256", modelSourceKey).update(JSON.stringify([
      upstream.base_url, upstream.upstream_protocol, upstream.proxy_url,
      Object.entries(upstream.extra_headers).sort(([left], [right]) => left.localeCompare(right)),
      credential.apiKey, credential.oauthAccountId ?? null,
      credential.oauthAccountId ? oauth?.status(credential.oauthAccountId) ?? "missing" : null,
      upstream.model_access ?? null,
      enabledApiKeyPool(upstream)[0]?.model_access ?? null,
      enabledApiKeyPool(upstream)[0]?.model_override ?? ""
    ])).digest("base64url"),
    connection_revision: createHmac("sha256", modelSourceKey).update(JSON.stringify([
      upstream.base_url, upstream.upstream_protocol, upstream.proxy_url,
      Object.entries(upstream.extra_headers).sort(([left], [right]) => left.localeCompare(right)),
      upstream.api_key, upstream.api_key_env, process.env[upstream.api_key_env.trim()] ?? null,
      (upstream.api_keys ?? []).map(key => [key.id, key.api_key]).sort(([left], [right]) => left.localeCompare(right)),
      upstream.oauth_account_id ?? null
    ])).digest("base64url"),
    base_url: publicRouteUrl(upstream.base_url),
    base_url_identity: routeUrlIdentity(upstream.base_url),
    api_key_env: upstream.api_key_env,
    api_key_priority: upstream.api_key_priority ?? 0,
    host: safeHost(upstream.base_url),
    extra_header_names: Object.keys(upstream.extra_headers).sort(),
    proxy_configured: upstream.proxy_url.trim().length > 0,
    proxy_host: proxy?.host ?? null,
    proxy_authenticated: Boolean(proxy && (proxy.username || proxy.password)),
    upstream_protocol: upstream.upstream_protocol,
    stored_api_key: directApiKeyConfigured(upstream.api_key),
    stored_api_key_tail: upstream.api_key.trim().slice(-4),
    api_key_configured: credential.oauthAccountId
      ? ["connected", "expired"].includes(oauth?.status(credential.oauthAccountId) ?? "missing")
      : credential.apiKeyConfigured,
    api_key_source: credential.apiKeySource,
    active_api_key_env: credential.activeApiKeyEnv,
    active_credential_scope: credential.activeCredentialScope,
    ...(upstream.oauth_account_id ? { oauth_account_id: upstream.oauth_account_id } : {}),
    ...(credential.oauthAccountId ? { oauth_status: oauth?.status(credential.oauthAccountId) ?? "missing" } : {}),
    api_keys: upstream.api_keys && upstream.api_keys.length > 0
      ? upstream.api_keys.map((key) => ({
          id: key.id,
          label: key.label,
          tail: key.api_key.slice(-4),
          enabled: key.enabled,
          priority: key.priority ?? 0,
          ...(key.model_override ? { model_override: key.model_override } : {}),
          ...(key.model_access ? { model_access: cloneModelAccess(key.model_access) } : {}),
          ...(key.admission ? { admission: { ...key.admission } } : {}),
          ...(key.rate_limit ? { rate_limit: { ...key.rate_limit } } : {})
        }))
      : null,
    ...(upstream.model_access ? { model_access: cloneModelAccess(upstream.model_access) } : {})
  };
}

function cloneModelAccess(policy: NonNullable<UpstreamConfig["model_access"]>) {
  return { mode: policy.mode, models: [...policy.models] };
}
