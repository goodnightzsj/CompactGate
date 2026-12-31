import type {
  CompactGateConfig,
  CredentialScope,
  HealthProcessRuntime,
  HealthResponse,
  HealthSearchFallback,
  HealthSearchFallbackEndpoint,
  PublicCredentialState,
  UpstreamConfig
} from "../shared/types.js";
import { resolveRouteCredential } from "./credentials.js";
import { compactUpstreamBaseUrl } from "./routing.js";
import type { RequestLogger } from "./logger.js";
import type { DebugCaptureWriter } from "./debug-capture.js";
import { CODEX_PROTOCOL_LOG_LIMIT } from "./codex-version.js";
import type { CodexVersionMonitor } from "./codex-version.js";
import type { ClientIdentityStore } from "./client-identity-store.js";
import type { PrimaryFailoverState } from "./primary-failover.js";
import type { ClaudeKeyPoolState } from "./claude-key-pool.js";
import { isValidBaseUrl } from "./config-internals.js";
import type { OAuthStore } from "./oauth-store.js";
import { publicRouteUrl } from "../shared/route-url.js";
import { mergeSchedulingEvents } from "./scheduling-events.js";
import type { Server } from "node:net";
import os from "node:os";

export function tcpListenAddress(server: Server): string | null {
  const bound = server.address();
  if (!bound || typeof bound === "string") return null;
  return `${bound.family === "IPv6" ? `[${bound.address}]` : bound.address}:${bound.port}`;
}

const PROCESS_STARTED_AT_MS = Date.now() - Math.round(process.uptime() * 1000);

function processRuntime(): HealthProcessRuntime {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  const load = os.loadavg();
  return {
    pid: process.pid,
    node_version: process.version,
    started_at: new Date(PROCESS_STARTED_AT_MS).toISOString(),
    uptime_ms: Math.max(0, Date.now() - PROCESS_STARTED_AT_MS),
    memory: {
      rss_bytes: Math.max(0, Math.round(memory.rss)),
      heap_used_bytes: Math.max(0, Math.round(memory.heapUsed)),
      heap_total_bytes: Math.max(0, Math.round(memory.heapTotal)),
      system_total_bytes: os.totalmem(),
      system_free_bytes: os.freemem()
    },
    cpu: {
      load_average: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
      cpu_count: Math.max(1, os.availableParallelism()),
      user_ms: Math.max(0, Math.round(cpu.user / 1000)),
      system_ms: Math.max(0, Math.round(cpu.system / 1000))
    }
  };
}

export function healthForConfig(
  config: CompactGateConfig,
  listen: string | null,
  logger: RequestLogger,
  codexVersionMonitor: CodexVersionMonitor,
  clientIdentity: ClientIdentityStore,
  primaryFailover: PrimaryFailoverState,
  claudeKeyPool: ClaudeKeyPoolState,
  oauth?: OAuthStore,
  captureWriter?: DebugCaptureWriter
): HealthResponse {
  const routeState = (
    scope: CredentialScope,
    upstream: UpstreamConfig,
    effectiveBaseUrl = upstream.base_url
  ): { status: "configured" | "invalid"; base_url: string; host: string | null } & PublicCredentialState => {
    const credential = resolveRouteCredential(scope, config);
    return {
      status: isValidBaseUrl(effectiveBaseUrl) ? "configured" : "invalid",
      base_url: publicRouteUrl(upstream.base_url),
      host: hostOrNull(upstream.base_url),
      api_key_env: upstream.api_key_env,
      stored_api_key: upstream.api_key.trim().length > 0,
      stored_api_key_tail: upstream.api_key.trim().slice(-4),
      api_key_configured: credential.oauthAccountId
        ? ["connected", "expired"].includes(oauth?.status(credential.oauthAccountId) ?? "missing")
        : credential.apiKeyConfigured,
      api_key_source: credential.apiKeySource,
      active_api_key_env: credential.activeApiKeyEnv,
      active_credential_scope: credential.activeCredentialScope,
      ...(upstream.oauth_account_id ? { oauth_account_id: upstream.oauth_account_id } : {}),
      ...(credential.oauthAccountId ? { oauth_status: oauth?.status(credential.oauthAccountId) ?? "missing" } : {})
    };
  };

  const compactBaseUrl = compactUpstreamBaseUrl(config);
  const capture = captureWriter?.usage() ?? {
    directory: null,
    bytes: null,
    max_bytes: config.logging.capture_dir_max_bytes
  };
  return {
    status: "ok",
    time: new Date().toISOString(),
    runtime: processRuntime(),
    listen,
    logger: logger.getPersistenceHealth(),
    capture,
    codex: codexVersionMonitor.snapshot(
      logger.recentLogs({ route: "compact", limit: CODEX_PROTOCOL_LOG_LIMIT })
    ),
    client_identity: clientIdentity.status(),
    primary_failover: primaryFailover.snapshot(config),
    claude_scheduling: claudeKeyPool.snapshot(config),
    scheduling_events: mergeSchedulingEvents(
      primaryFailover.schedulingEvents(config),
      claudeKeyPool.schedulingEvents(config)
    ),
    search_fallback: searchFallbackHealth(config, logger),
    primary: routeState("primary", config.primary),
    compact: {
      ...routeState("compact", config.compact, compactBaseUrl),
      effective_base_url: publicRouteUrl(compactBaseUrl),
      effective_host: hostOrNull(compactBaseUrl)
    },
    claude: {
      primary: routeState("claude_primary", config.claude.primary),
      compact: routeState("claude_compact", config.claude.compact)
    }
  };
}

export function hostOrNull(value: string): string | null {
  return URL.parse(value)?.host ?? null;
}

/** Runtime readiness for the optional search fallback: names and booleans only, never tokens. */
function searchFallbackHealth(config: CompactGateConfig, logger: RequestLogger): HealthSearchFallback {
  const fallback = config.web_search_fallback;
  const endpoint = (provider: HealthSearchFallbackEndpoint["provider"]): HealthSearchFallbackEndpoint => {
    const saved = fallback?.[provider];
    const authorizationEnv = saved?.authorization_env ?? "";
    return {
      provider,
      url: saved?.url ?? "",
      tool_name: saved?.tool_name ?? (provider === "mysearch" ? "search" : "tavily_search"),
      authorization_env: authorizationEnv,
      // Empty env name means the endpoint expects no bearer token.
      authorization_configured: authorizationEnv ? Boolean(process.env[authorizationEnv]?.trim()) : null
    };
  };
  return {
    configured: Boolean(fallback && (fallback.mysearch.url || fallback.tavily.url)),
    on_error: fallback?.on_error ?? "unsupported",
    max_searches: fallback?.max_searches ?? 4,
    endpoints: [endpoint("mysearch"), endpoint("tavily")],
    remembered_unsupported: logger.webSearchCapabilities.remembered(10)
  };
}
