import { validateHeaderName, validateHeaderValue } from "node:http";
import { isIPv6 } from "node:net";
import { hasNestedClaudeRoutes } from "../shared/claude-route-shape.js";
import { isApiKeyPriority, MAX_API_KEY_PRIORITY } from "../shared/api-key-priority.js";
import { isModelAccessMode } from "../shared/model-access.js";
import type {
  ClaudeModelMap,
  ClaudePrimaryConfig,
  ClaudeSceneMap,
  CompactGateRuntimeConfig,
  CompactModelMode,
  CompactUpstreamMode,
  KeyAdmissionPolicy,
  KeyRateLimitPolicy,
  ModelAccessMode,
  ModelAccessPolicy,
  PrimaryKeyStrategy,
  PrimaryReasoningEffort,
  PrimaryStatePortabilityMode,
  UpstreamApiKey,
  UpstreamConfig,
  UpstreamProtocol
} from "../shared/types.js";
import type { WebSearchFallbackConfig, WebSearchFallbackTrigger } from "../shared/types.js";
import { MAX_ADMISSION_IN_FLIGHT, MAX_ADMISSION_PENDING, MAX_ADMISSION_WAIT_MS } from "../shared/admission.js";
import { MAX_RATE_LIMIT_REQUESTS, MAX_RATE_LIMIT_WINDOW_MS, MIN_RATE_LIMIT_WINDOW_MS } from "../shared/rate-limit.js";
import { CLAUDE_MODEL_MAP_ROLES, CLAUDE_SCENES } from "./config-defaults.js";
import { DIRECT_API_KEY_ID } from "./credentials.js";
import {
  ConfigError,
  isRecord,
  isValidBaseUrl,
  MAX_CLAUDE_LONG_CONTEXT_BYTES,
  readBoolean,
  readChild,
  readNullableString,
  readNumber,
  readRouteUrl,
  readString
} from "./config-internals.js";
import { parseHttpConnectProxyUrl } from "./upstream-proxy-url.js";

const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647;
const MAX_EXTRA_HEADERS = 64;
const MAX_EXTRA_HEADER_BYTES = 16 * 1024;
const FORBIDDEN_EXTRA_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "proxy-authenticate",
  "x-api-key",
  "api-key",
  "anthropic-api-key",
  "x-anthropic-api-key",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

export function validateRuntimeConfig(config: CompactGateRuntimeConfig): void {
  parseListenAddress(config.listen);
  // ponytail: per-route grouping means a config broken in two categories now surfaces the
  // first route's error instead of the first category's. Messages are unchanged; if error
  // precedence ever becomes contractual, hoist each check back into its own loop.
  for (const [field, upstream] of [
    ["primary", config.primary],
    ["compact", config.compact],
    ["claude.primary", config.claude.primary],
    ["claude.compact", config.claude.compact]
  ] as const) {
    validateBaseUrl(upstream.base_url, `${field}.base_url`);
    validateUpstreamProtocol(upstream.upstream_protocol, `${field}.upstream_protocol`);
    validateEnvName(upstream.api_key_env, `${field}.api_key_env`);
    validateExtraHeaders(upstream.extra_headers, `${field}.extra_headers`);
    validateProxyUrl(upstream.proxy_url, upstream.base_url, `${field}.proxy_url`);
    validateApiKeys(upstream.api_keys, `${field}.api_keys`);
    validateModelAccess(upstream.model_access, `${field}.model_access`);
    readApiKeyPriority(upstream.api_key_priority, undefined, `${field}.api_key_priority`);
    if (upstream.oauth_account_id !== undefined) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(upstream.oauth_account_id)) {
        throw new ConfigError(`${field}.oauth_account_id must reference an OAuth connection.`);
      }
      if (upstream.api_key.trim() || upstream.api_key_env.trim() || upstream.api_keys?.length) {
        throw new ConfigError(`${field}: OAuth and manual API credentials are mutually exclusive.`);
      }
    }
  }
  validateOptionalModelName(config.primary.model_override ?? "", "primary.model_override");
  validatePrimaryReasoningEffort(config.primary.reasoning_effort);
  validateStateDomainId(config.primary.state_domain_id);
  readKeyStrategy(config.primary.key_strategy, "fill_first");
  validateOptionalModelName(config.claude.primary.model_override, "claude.primary.model_override");
  validateOptionalModelName(config.claude.compact.model_override, "claude.compact.model_override");
  validateClaudeModelMap(config.claude.model_map);
  validateClaudeSceneMap(config.claude.scene_map);
  if (
    !Number.isInteger(config.claude.long_context_bytes) ||
    config.claude.long_context_bytes < 0 ||
    config.claude.long_context_bytes > MAX_CLAUDE_LONG_CONTEXT_BYTES
  ) {
    throw new ConfigError(
      `claude.long_context_bytes must be between 0 and ${MAX_CLAUDE_LONG_CONTEXT_BYTES}.`
    );
  }
  validateUpstreamMode(config.compact.upstream_mode, "compact.upstream_mode");
  validateUpstreamMode(config.claude.compact.upstream_mode, "claude.compact.upstream_mode");
  validateModelMode(config.compact.model_mode);

  if (!config.compact.model_template.includes("{model}")) {
    throw new ConfigError("compact.model_template must include {model}.");
  }

  if (
    config.compact.model_mode === "custom" &&
    config.compact.model_override.trim().length === 0
  ) {
    throw new ConfigError("compact.model_override is required in custom mode.");
  }

  validateTimeoutMs(config.timeouts.primary_ms, "timeouts.primary_ms");
  validateTimeoutMs(config.timeouts.compact_ms, "timeouts.compact_ms");
  validateTimeoutMs(config.timeouts.claude_ms, "timeouts.claude_ms");
  validatePrimaryFailover(config.primary_failover);
  if (config.web_search_fallback) mergeWebSearchFallback(undefined, config.web_search_fallback);

  if (
    !Number.isInteger(config.logging.keep_recent) ||
    config.logging.keep_recent < 1 ||
    config.logging.keep_recent > 2_000
  ) {
    throw new ConfigError("logging.keep_recent must be between 1 and 2000.");
  }

  if (
    !Number.isInteger(config.logging.capture_body_max_bytes) ||
    config.logging.capture_body_max_bytes <= 0
  ) {
    throw new ConfigError("logging.capture_body_max_bytes must be a positive integer byte count.");
  }

  if (
    !Number.isInteger(config.logging.capture_dir_max_bytes) ||
    config.logging.capture_dir_max_bytes <= 0
  ) {
    throw new ConfigError("logging.capture_dir_max_bytes must be a positive integer byte count.");
  }

  if (
    !Number.isInteger(config.logging.max_database_bytes) ||
    config.logging.max_database_bytes <= 0
  ) {
    throw new ConfigError("logging.max_database_bytes must be a positive integer byte count.");
  }
}

export function parseListenAddress(listen: string): { host: string; port: number } {
  const index = listen.lastIndexOf(":");
  if (index <= 0) {
    throw new ConfigError("listen must be formatted as host:port.");
  }

  const authorityHost = listen.slice(0, index);
  const host = authorityHost.startsWith("[") && authorityHost.endsWith("]") && isIPv6(authorityHost.slice(1, -1))
    ? authorityHost.slice(1, -1) : authorityHost;
  const portText = listen.slice(index + 1);
  const port = /^\d+$/.test(portText) ? Number(portText) : Number.NaN;

  if (!host || !Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new ConfigError("listen must contain a valid host and port.");
  }

  return { host, port };
}

export function validateBaseUrl(value: string, field: string): void {
  if (!isValidBaseUrl(value)) {
    throw new ConfigError(`${field} must be a valid http or https URL.`);
  }
}

export function mergeRuntimeConfig(
  base: CompactGateRuntimeConfig,
  patch: unknown
): CompactGateRuntimeConfig {
  const patchRecord = isRecord(patch) ? patch : {};
  const compactPatch = readChild(patchRecord.compact);
  const webSearchFallback = mergeWebSearchFallbackPatch(base.web_search_fallback, patchRecord.web_search_fallback);

  return {
    listen: readString(patchRecord.listen, base.listen),
    ...(webSearchFallback ? { web_search_fallback: webSearchFallback } : {}),
    primary: mergePrimaryConfig(base.primary, readChild(patchRecord.primary)),
    compact: {
      ...mergeUpstreamConfig(base.compact, compactPatch),
      upstream_mode: readString(
        compactPatch.upstream_mode,
        base.compact.upstream_mode
      ) as CompactUpstreamMode,
      model_mode: readString(
        compactPatch.model_mode,
        base.compact.model_mode
      ) as CompactModelMode,
      model_template: readString(
        compactPatch.model_template,
        base.compact.model_template
      ),
      model_override: readString(
        compactPatch.model_override,
        base.compact.model_override
      )
    },
    claude: mergeClaudeConfig(base.claude, readChild(patchRecord.claude)),
    timeouts: {
      primary_ms: readNumber(readChild(patchRecord.timeouts).primary_ms, base.timeouts.primary_ms),
      compact_ms: readNumber(readChild(patchRecord.timeouts).compact_ms, base.timeouts.compact_ms),
      claude_ms: readNumber(readChild(patchRecord.timeouts).claude_ms, base.timeouts.claude_ms)
    },
    logging: {
      redact_body: readBoolean(readChild(patchRecord.logging).redact_body, base.logging.redact_body),
      persist_body: readBoolean(readChild(patchRecord.logging).persist_body, base.logging.persist_body),
      keep_recent: readNumber(readChild(patchRecord.logging).keep_recent, base.logging.keep_recent),
      capture_dir: readNullableString(
        readChild(patchRecord.logging).capture_dir,
        base.logging.capture_dir
      ),
      capture_body_max_bytes: readNumber(
        readChild(patchRecord.logging).capture_body_max_bytes,
        base.logging.capture_body_max_bytes
      ),
      capture_dir_max_bytes: readNumber(
        readChild(patchRecord.logging).capture_dir_max_bytes,
        base.logging.capture_dir_max_bytes
      ),
      max_database_bytes: readNumber(
        readChild(patchRecord.logging).max_database_bytes,
        base.logging.max_database_bytes
      )
    },
    primary_failover: {
      auto_schedule: readBoolean(
        readChild(patchRecord.primary_failover).auto_schedule,
        base.primary_failover.auto_schedule
      ),
      state_portability: readPrimaryStatePortabilityMode(
        readChild(patchRecord.primary_failover).state_portability,
        base.primary_failover.state_portability
      ),
      state_recovery_retention_hours: readStateRecoveryRetention(
        readChild(patchRecord.primary_failover).state_recovery_retention_hours,
        base.primary_failover.state_recovery_retention_hours ?? 0
      )
    }
  };
}

/**
 * JSON patches cannot express deletion, so `null` removes the optional block.
 * Studio's disable switch sends it to keep the file free of an empty fallback
 * object; omitting the field still means "keep the stored value".
 */
function mergeWebSearchFallbackPatch(
  base: WebSearchFallbackConfig | undefined,
  patch: unknown
): WebSearchFallbackConfig | undefined {
  if (patch === null) return undefined;
  if (patch === undefined && base === undefined) return undefined;
  return mergeWebSearchFallback(base, patch);
}

function mergeWebSearchFallback(base: WebSearchFallbackConfig | undefined, patch: unknown): WebSearchFallbackConfig {
  if (patch !== undefined && !isRecord(patch)) throw new ConfigError("web_search_fallback must be an object.");
  const supplied = isRecord(patch) ? patch : {};
  const rawOnError = supplied.on_error === undefined ? base?.on_error : supplied.on_error;
  if (rawOnError !== undefined && rawOnError !== "unsupported" && rawOnError !== "search_failure" && rawOnError !== "always") {
    throw new ConfigError("web_search_fallback.on_error must be unsupported, search_failure or always.");
  }
  const rawMaxSearches = supplied.max_searches === undefined ? base?.max_searches : supplied.max_searches;
  const maxSearches = rawMaxSearches === undefined ? 4 : rawMaxSearches;
  if (typeof maxSearches !== "number" || !Number.isInteger(maxSearches) || maxSearches < 1 || maxSearches > 16) {
    throw new ConfigError("web_search_fallback.max_searches must be an integer between 1 and 16.");
  }
  const endpoint = (name: "mysearch" | "tavily") => {
    const value = supplied[name];
    if (value !== undefined && !isRecord(value)) throw new ConfigError(`web_search_fallback.${name} must be an object.`);
    const fields = isRecord(value) ? value : {};
    const result = { url: base?.[name].url ?? "", authorization_env: base?.[name].authorization_env ?? "",
      tool_name: base?.[name].tool_name ?? (name === "mysearch" ? "search" : "tavily_search") };
    for (const key of ["url", "authorization_env", "tool_name"] as const) {
      if (fields[key] !== undefined) {
        if (typeof fields[key] !== "string") throw new ConfigError(`web_search_fallback.${name}.${key} must be a string.`);
        result[key] = fields[key].trim();
      }
    }
    if (result.url) {
      validateBaseUrl(result.url, `web_search_fallback.${name}.url`);
      const url = new URL(result.url);
      if (url.username || url.password || url.search || url.hash) {
        throw new ConfigError(`web_search_fallback.${name}.url must not contain credentials, query parameters or a fragment; use authorization_env.`);
      }
    }
    validateEnvName(result.authorization_env, `web_search_fallback.${name}.authorization_env`);
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(result.tool_name)) throw new ConfigError(`web_search_fallback.${name}.tool_name is invalid.`);
    return result;
  };
  return { mysearch: endpoint("mysearch"), tavily: endpoint("tavily"),
    on_error: (rawOnError ?? "unsupported") as WebSearchFallbackTrigger, max_searches: maxSearches };
}

function validateTimeoutMs(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_NODE_TIMER_DELAY_MS) {
    throw new ConfigError(`${field} must be between 1 and ${MAX_NODE_TIMER_DELAY_MS}.`);
  }
}

function validatePrimaryFailover(value: CompactGateRuntimeConfig["primary_failover"]): void {
  const retention = value.state_recovery_retention_hours ?? 0;
  if (!Number.isInteger(retention) || retention < 0 || retention > 720) {
    throw new ConfigError("primary_failover.state_recovery_retention_hours must be an integer between 0 and 720 (0 disables content retention).");
  }
  if (typeof value.auto_schedule !== "boolean") {
    throw new ConfigError("primary_failover.auto_schedule must be a boolean.");
  }
  if (!["off", "recover_on_error"].includes(value.state_portability)) {
    throw new ConfigError(
      "primary_failover.state_portability must be off or recover_on_error."
    );
  }
}

function readStateRecoveryRetention(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number") throw new ConfigError("primary_failover.state_recovery_retention_hours must be a number.");
  return value;
}

function readPrimaryStatePortabilityMode(
  value: unknown,
  fallback: PrimaryStatePortabilityMode
): PrimaryStatePortabilityMode {
  const raw = readString(value, fallback);
  if (raw === "compatibility_first" || raw === "domain_aware") {
    return "recover_on_error";
  }
  return raw as PrimaryStatePortabilityMode;
}

function validateStateDomainId(value: string): void {
  if (value.length > 256 || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ConfigError("primary.state_domain_id must be at most 256 printable characters without surrounding whitespace.");
  }
}

function validateEnvName(value: string, field: string): void {
  if (value.trim().length === 0) {
    return;
  }

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new ConfigError(`${field} must be an environment variable name.`);
  }
}

const MAX_API_KEYS_PER_ROUTE = 16;

function validateApiKeys(value: UpstreamApiKey[] | undefined, field: string): void {
  if (!value) {
    return;
  }
  if (value.length > MAX_API_KEYS_PER_ROUTE) {
    throw new ConfigError(`${field} must contain at most ${MAX_API_KEYS_PER_ROUTE} entries.`);
  }

  const seen = new Set<string>();
  for (const [index, key] of value.entries()) {
    readApiKeyPriority(key.priority, undefined, `${field}[${index}].priority`);
    validateModelAccess(key.model_access, `${field}[${index}].model_access`);
    validateOptionalModelName(key.model_override ?? "", `${field}[${index}].model_override`);
    if (key.admission !== undefined) {
      validateKeyAdmission(key.admission, `${field}[${index}].admission`);
    }
    if (key.rate_limit !== undefined) {
      validateKeyRateLimit(key.rate_limit, `${field}[${index}].rate_limit`);
    }
    // The id is what patch merge and failover health key on — a blank or
    // duplicated one would either orphan or conflate two credentials.
    if (key.id.trim().length === 0) {
      throw new ConfigError(`${field}[${index}].id must be a non-empty string.`);
    }
    // The route's own `api_key` joins the pool under this id, so an explicit
    // entry claiming it would share one `profileId#keyId` health record with a
    // different credential — quarantining one would cool the other.
    if (key.id === DIRECT_API_KEY_ID) {
      throw new ConfigError(`${field}[${index}].id must not be the reserved id ${DIRECT_API_KEY_ID}.`);
    }
    if (seen.has(key.id)) {
      throw new ConfigError(`${field} contains a duplicate key id: ${key.id}.`);
    }
    seen.add(key.id);
  }
}

function validateExtraHeaders(value: Record<string, string>, field: string): void {
  const entries = Object.entries(value);
  if (entries.length > MAX_EXTRA_HEADERS) {
    throw new ConfigError(`${field} must contain at most ${MAX_EXTRA_HEADERS} headers.`);
  }

  let totalBytes = 0;
  for (const [name, headerValue] of entries) {
    const lowerName = name.toLowerCase();
    if (FORBIDDEN_EXTRA_HEADERS.has(lowerName)) {
      throw new ConfigError(`${field}.${name} cannot override a protected header.`);
    }
    try {
      validateHeaderName(name);
      validateHeaderValue(name, headerValue);
    } catch {
      throw new ConfigError(`${field}.${name} must be a valid HTTP header.`);
    }
    totalBytes += Buffer.byteLength(name) + Buffer.byteLength(headerValue);
  }

  if (totalBytes > MAX_EXTRA_HEADER_BYTES) {
    throw new ConfigError(`${field} must be ${MAX_EXTRA_HEADER_BYTES} bytes or fewer.`);
  }
}

function validateProxyUrl(value: string, baseUrl: string, field: string): void {
  if (value.trim().length === 0) {
    return;
  }
  if (new URL(baseUrl).protocol !== "https:") {
    throw new ConfigError(`${field} requires an https upstream URL.`);
  }
  try {
    parseHttpConnectProxyUrl(value);
  } catch (error) {
    throw new ConfigError(`${field}: ${error instanceof Error ? error.message : "Invalid proxy URL."}`);
  }
}

function validateModelMode(value: string): asserts value is CompactModelMode {
  if (value !== "linked" && value !== "custom") {
    throw new ConfigError("compact.model_mode must be linked or custom.");
  }
}

function validatePrimaryReasoningEffort(value: string): asserts value is PrimaryReasoningEffort {
  if (!["", "none", "low", "medium", "high", "xhigh", "max"].includes(value)) {
    throw new ConfigError(
      "primary.reasoning_effort must be empty, none, low, medium, high, xhigh, or max."
    );
  }
}

function validateOptionalModelName(value: string, field: string): void {
  if (value.trim().length > 256) {
    throw new ConfigError(`${field} must be 256 characters or fewer.`);
  }
}

const MAX_MODEL_ACCESS_MODELS = 128;
const MODEL_ACCESS_WILDCARD_PATTERN = /[*?[\]]/;

function validateModelAccess(value: ModelAccessPolicy | undefined, field: string): void {
  if (value === undefined) {
    return;
  }
  if (!isRecord(value) || !isModelAccessMode(value.mode) || !Array.isArray(value.models)) {
    throw new ConfigError(
      `${field} must be an object with mode "all", "allowlist", or "denylist" and a models array.`
    );
  }
  if (value.models.length > MAX_MODEL_ACCESS_MODELS) {
    throw new ConfigError(`${field}.models must contain at most ${MAX_MODEL_ACCESS_MODELS} entries.`);
  }
  const seen = new Set<string>();
  for (const [index, model] of value.models.entries()) {
    if (typeof model !== "string" || model.trim().length === 0) {
      throw new ConfigError(`${field}.models[${index}] must be a non-empty model name.`);
    }
    if (model !== model.trim()) {
      throw new ConfigError(`${field}.models[${index}] must not have surrounding whitespace.`);
    }
    if (model.length > 256) {
      throw new ConfigError(`${field}.models[${index}] must be 256 characters or fewer.`);
    }
    if (/[\u0000-\u001f\u007f]/.test(model)) {
      throw new ConfigError(`${field}.models[${index}] must be a printable model name.`);
    }
    if (MODEL_ACCESS_WILDCARD_PATTERN.test(model)) {
      throw new ConfigError(`${field}.models[${index}] must be an exact model name; wildcards are not supported.`);
    }
    if (seen.has(model)) {
      throw new ConfigError(`${field}.models contains a duplicate model: ${model}.`);
    }
    seen.add(model);
  }
  if (value.mode === "all" && value.models.length > 0) {
    throw new ConfigError(`${field}.models must be empty when mode is "all".`);
  }
  if (value.mode !== "all" && value.models.length === 0) {
    throw new ConfigError(`${field}.models must contain at least one model when mode is "${value.mode}".`);
  }
}

function cloneModelAccess(policy: ModelAccessPolicy): ModelAccessPolicy {
  return { mode: policy.mode, models: [...policy.models] };
}

function validateKeyAdmission(value: unknown, field: string): void {
  if (!isRecord(value)) {
    throw new ConfigError(`${field} must be an object with max_in_flight, max_pending, and max_wait_ms.`);
  }
  if (!Number.isInteger(value.max_in_flight) || (value.max_in_flight as number) < 1 || (value.max_in_flight as number) > MAX_ADMISSION_IN_FLIGHT) {
    throw new ConfigError(`${field}.max_in_flight must be an integer between 1 and ${MAX_ADMISSION_IN_FLIGHT}.`);
  }
  if (!Number.isInteger(value.max_pending) || (value.max_pending as number) < 0 || (value.max_pending as number) > MAX_ADMISSION_PENDING) {
    throw new ConfigError(`${field}.max_pending must be an integer between 0 and ${MAX_ADMISSION_PENDING}.`);
  }
  if (!Number.isInteger(value.max_wait_ms) || (value.max_wait_ms as number) < 0 || (value.max_wait_ms as number) > MAX_ADMISSION_WAIT_MS) {
    throw new ConfigError(`${field}.max_wait_ms must be an integer between 0 and ${MAX_ADMISSION_WAIT_MS}.`);
  }
}

function cloneKeyAdmission(policy: KeyAdmissionPolicy): KeyAdmissionPolicy {
  return {
    max_in_flight: policy.max_in_flight,
    max_pending: policy.max_pending,
    max_wait_ms: policy.max_wait_ms
  };
}

function validateKeyRateLimit(value: unknown, field: string): void {
  if (!isRecord(value)) {
    throw new ConfigError(`${field} must be an object with max_requests and window_ms.`);
  }
  if (!Number.isInteger(value.max_requests) || (value.max_requests as number) < 1 || (value.max_requests as number) > MAX_RATE_LIMIT_REQUESTS) {
    throw new ConfigError(`${field}.max_requests must be an integer between 1 and ${MAX_RATE_LIMIT_REQUESTS}.`);
  }
  if (!Number.isInteger(value.window_ms) || (value.window_ms as number) < MIN_RATE_LIMIT_WINDOW_MS || (value.window_ms as number) > MAX_RATE_LIMIT_WINDOW_MS) {
    throw new ConfigError(`${field}.window_ms must be an integer between ${MIN_RATE_LIMIT_WINDOW_MS} and ${MAX_RATE_LIMIT_WINDOW_MS}.`);
  }
}

function cloneKeyRateLimit(policy: KeyRateLimitPolicy): KeyRateLimitPolicy {
  return { max_requests: policy.max_requests, window_ms: policy.window_ms };
}

function readKeyRateLimit(
  value: unknown,
  fallback: KeyRateLimitPolicy | undefined,
  field: string
): KeyRateLimitPolicy | undefined {
  if (value === undefined) {
    return fallback ? cloneKeyRateLimit(fallback) : undefined;
  }
  if (value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ConfigError(`${field} must be a JSON object or null.`);
  }
  validateKeyRateLimit(value, field);
  return cloneKeyRateLimit(value as unknown as KeyRateLimitPolicy);
}

/**
 * Merge an optional per-key admission policy. `undefined` keeps the baseline,
 * `null` clears it, and an object replaces it wholesale.
 */
function readKeyAdmission(
  value: unknown,
  fallback: KeyAdmissionPolicy | undefined,
  field: string
): KeyAdmissionPolicy | undefined {
  if (value === undefined) {
    return fallback ? cloneKeyAdmission(fallback) : undefined;
  }
  if (value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ConfigError(`${field} must be a JSON object or null.`);
  }
  validateKeyAdmission(value, field);
  return cloneKeyAdmission(value as unknown as KeyAdmissionPolicy);
}

/**
 * Merge an optional model access policy. `undefined` keeps the baseline,
 * `null` clears it, and an object replaces it wholesale (lists are not merged,
 * because a policy is one allow/deny statement).
 */
function readModelAccess(
  value: unknown,
  fallback: ModelAccessPolicy | undefined,
  field: string
): ModelAccessPolicy | undefined {
  if (value === undefined) {
    return fallback ? cloneModelAccess(fallback) : undefined;
  }
  if (value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ConfigError(`${field} must be a JSON object or null.`);
  }
  if (typeof value.mode !== "string") {
    throw new ConfigError(`${field}.mode must be "all", "allowlist", or "denylist".`);
  }
  if (value.models !== undefined && !Array.isArray(value.models)) {
    throw new ConfigError(`${field}.models must be an array of model names.`);
  }
  const models = (value.models ?? []).map((item, index) => {
    if (typeof item !== "string") {
      throw new ConfigError(`${field}.models[${index}] must be a string.`);
    }
    return item.trim();
  });
  const policy: ModelAccessPolicy = { mode: value.mode as ModelAccessMode, models };
  validateModelAccess(policy, field);
  return policy;
}

function validateClaudeModelMap(modelMap: ClaudeModelMap): void {
  for (const role of CLAUDE_MODEL_MAP_ROLES) {
    validateOptionalModelName(modelMap[role] ?? "", `claude.model_map.${role}`);
  }
}

function validateClaudeSceneMap(sceneMap: ClaudeSceneMap): void {
  for (const scene of CLAUDE_SCENES) {
    const target = sceneMap[scene];
    if (
      target.profile_id.length > 256 ||
      target.profile_id.trim() !== target.profile_id ||
      /[\u0000-\u001f\u007f]/.test(target.profile_id)
    ) {
      throw new ConfigError(
        `claude.scene_map.${scene}.profile_id must be at most 256 printable characters without surrounding whitespace.`
      );
    }
    validateOptionalModelName(target.model, `claude.scene_map.${scene}.model`);
  }
}

function validateUpstreamMode(value: string, field: string): asserts value is CompactUpstreamMode {
  if (value !== "split" && value !== "primary") {
    // Named field: a bad `claude.compact.upstream_mode` used to report
    // `compact.upstream_mode`, pointing the reader at the Codex route.
    throw new ConfigError(`${field} must be split or primary.`);
  }
}

function validateUpstreamProtocol(value: string, field: string): asserts value is UpstreamProtocol {
  if (!["openai_responses", "anthropic_messages", "openai_chat"].includes(value)) {
    throw new ConfigError(`${field} must be openai_responses, anthropic_messages, or openai_chat.`);
  }
}

function readUpstreamProtocol(value: unknown, fallback: UpstreamProtocol): UpstreamProtocol {
  return readString(value, fallback) as UpstreamProtocol;
}

function mergeUpstreamConfig(
  base: UpstreamConfig,
  patch: Record<string, unknown>
): UpstreamConfig & { model_override: string } {
  const apiKeys = mergeApiKeys(patch.api_keys, base.api_keys);
  const modelAccess = readModelAccess(patch.model_access, base.model_access, "model_access");
  const priority = readApiKeyPriority(patch.api_key_priority, base.api_key_priority, "api_key_priority");
  const oauthId = patch.oauth_account_id === undefined ? base.oauth_account_id
    : patch.oauth_account_id === null || patch.oauth_account_id === "" ? undefined
      : patch.oauth_account_id;
  if (oauthId !== undefined && (typeof oauthId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(oauthId))) {
    throw new ConfigError("oauth_account_id must be a connection ID or null to clear it.");
  }
  return {
    base_url: readRouteUrl(patch.base_url, base.base_url),
    api_key: readString(patch.api_key, base.api_key),
    ...(priority !== undefined ? { api_key_priority: priority } : {}),
    api_key_env: readString(patch.api_key_env, base.api_key_env),
    ...(oauthId ? { oauth_account_id: oauthId } : {}),
    // An absent pool must not materialize as an `api_keys: undefined` key —
    // persisted files and deep-equality expectations stay byte-identical to a
    // pool-free configuration.
    ...(apiKeys ? { api_keys: apiKeys } : {}),
    extra_headers: readExtraHeaders(patch.extra_headers, base.extra_headers),
    proxy_url: readString(patch.proxy_url, base.proxy_url),
    upstream_protocol: readUpstreamProtocol(patch.upstream_protocol, base.upstream_protocol),
    model_override: readString(patch.model_override, base.model_override ?? ""),
    ...(modelAccess ? { model_access: modelAccess } : {})
  };
}

/**
 * Pool entries merge by `id`: a patch that restates an entry may omit `api_key`,
 * and the stored secret is inherited from the baseline entry. Reading it as the
 * empty string would wipe every key the patch did not restate — the public
 * config never returns plaintext, so a client cannot restate them. Omitting
 * `api_keys` entirely keeps the baseline pool; an explicitly empty array clears
 * it, falling back to the single `api_key` above.
 */
function mergeApiKeys(
  value: unknown,
  base: UpstreamApiKey[] | undefined
): UpstreamApiKey[] | undefined {
  if (value === undefined) {
    return base?.map((key) => ({
      ...key,
      ...(key.admission ? { admission: cloneKeyAdmission(key.admission) } : {}),
      ...(key.rate_limit ? { rate_limit: cloneKeyRateLimit(key.rate_limit) } : {})
    }));
  }
  if (!Array.isArray(value)) {
    throw new ConfigError("api_keys must be an array of key pool entries.");
  }

  const baseline = new Map((base ?? []).map((key) => [key.id, key]));
  const merged = value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new ConfigError("api_keys entries must be JSON objects.");
    }
    const id = readString(entry.id, "");
    const existing = baseline.get(id);
    const priority = readApiKeyPriority(entry.priority, existing?.priority, `api_keys[${index}].priority`);
    const modelAccess = readModelAccess(entry.model_access, existing?.model_access, `api_keys[${index}].model_access`);
    const admission = readKeyAdmission(entry.admission, existing?.admission, `api_keys[${index}].admission`);
    const rateLimit = readKeyRateLimit(entry.rate_limit, existing?.rate_limit, `api_keys[${index}].rate_limit`);
    if (entry.model_override !== undefined && entry.model_override !== null && typeof entry.model_override !== "string") {
      throw new ConfigError(`api_keys[${index}].model_override must be a string.`);
    }
    const modelOverride = entry.model_override === null
      ? ""
      : readString(entry.model_override, existing?.model_override ?? "");
    return {
      id,
      label: readString(entry.label, existing?.label ?? ""),
      api_key: Object.hasOwn(entry, "api_key")
        ? readString(entry.api_key, "")
        : existing?.api_key ?? "",
      enabled: typeof entry.enabled === "boolean" ? entry.enabled : existing?.enabled ?? true,
      ...(priority !== undefined ? { priority } : {}),
      ...(modelOverride ? { model_override: modelOverride } : {}),
      ...(modelAccess ? { model_access: modelAccess } : {}),
      ...(admission ? { admission } : {}),
      ...(rateLimit ? { rate_limit: rateLimit } : {})
    };
  });

  // An empty pool is the single-key configuration, not a distinct state — keep
  // it out of the file so the single `api_key` stays the one source of truth.
  return merged.length > 0 ? merged : undefined;
}

function readApiKeyPriority(value: unknown, fallback: number | undefined, field: string): number | undefined {
  const priority = value === undefined ? fallback : value;
  if (priority !== undefined && !isApiKeyPriority(priority)) {
    throw new ConfigError(`${field} must be an integer between 0 and ${MAX_API_KEY_PRIORITY}.`);
  }
  return priority;
}

function readExtraHeaders(
  value: unknown,
  fallback: Record<string, string>
): Record<string, string> {
  if (value === undefined) {
    return { ...fallback };
  }
  if (!isRecord(value)) {
    throw new ConfigError("extra_headers must be a JSON object containing string values.");
  }

  const next: Record<string, string> = Object.create(null);
  for (const [name, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== "string") {
      throw new ConfigError("extra_headers must be a JSON object containing string values.");
    }
    const lowerName = name.toLowerCase();
    if (Object.hasOwn(next, lowerName)) {
      throw new ConfigError(`extra_headers contains a duplicate header: ${name}.`);
    }
    next[lowerName] = headerValue;
  }
  return next;
}

function mergePrimaryConfig(
  base: CompactGateRuntimeConfig["primary"],
  patch: Record<string, unknown>
): CompactGateRuntimeConfig["primary"] {
  return {
    ...mergeUpstreamConfig(base, patch),
    reasoning_effort: readString(
      patch.reasoning_effort,
      base.reasoning_effort
    ) as PrimaryReasoningEffort,
    state_domain_id: readString(patch.state_domain_id, base.state_domain_id),
    ...mergePrimaryPolicies(base, patch)
  };
}

function readStickyReserveSeconds(value: unknown, fallback: number): number {
  const seconds = readNumber(value, fallback);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86_400) {
    throw new ConfigError("primary.sticky_reserve_seconds must be an integer between 0 and 86400.");
  }
  return seconds;
}

function readKeyStrategy(value: unknown, fallback: PrimaryKeyStrategy): PrimaryKeyStrategy {
  const strategy = readString(value, fallback) as PrimaryKeyStrategy;
  if (strategy !== "fill_first" && strategy !== "spread") {
    throw new ConfigError("primary.key_strategy must be either fill_first or spread.");
  }
  return strategy;
}

function mergePrimaryPolicies(
  base: Pick<ClaudePrimaryConfig, "key_strategy" | "rotation_opt_out" | "sticky_reserve_seconds">,
  patch: Record<string, unknown>
): Pick<ClaudePrimaryConfig, "key_strategy" | "rotation_opt_out" | "sticky_reserve_seconds"> {
  return {
    key_strategy: readKeyStrategy(patch.key_strategy, base.key_strategy),
    rotation_opt_out: typeof patch.rotation_opt_out === "boolean"
      ? patch.rotation_opt_out
      : base.rotation_opt_out,
    sticky_reserve_seconds: readStickyReserveSeconds(
      patch.sticky_reserve_seconds,
      base.sticky_reserve_seconds
    )
  };
}

function mergeClaudeConfig(
  base: CompactGateRuntimeConfig["claude"],
  patch: Record<string, unknown>
): CompactGateRuntimeConfig["claude"] {
  const primaryPatch = readChild(patch.primary);
  const compactPatch = readChild(patch.compact);
  const modelMapPatch = readChild(patch.model_map);
  const sceneMapPatch = readChild(patch.scene_map);
  const sceneMap = mergeClaudeSceneMap(base.scene_map, sceneMapPatch);
  const longContextBytes = readNumber(patch.long_context_bytes, base.long_context_bytes);

  if (hasNestedClaudeRoutes(patch)) {
    const modelMap = mergeClaudeModelMap(base.model_map, modelMapPatch);
    if (!Object.hasOwn(modelMapPatch, "default") && typeof primaryPatch.model_override === "string") {
      modelMap.default = primaryPatch.model_override.trim();
    }
    return {
      primary: {
        ...mergeUpstreamConfig(base.primary, primaryPatch),
        model_override: modelMap.default,
        ...mergePrimaryPolicies(base.primary, primaryPatch)
      },
      compact: mergeClaudeCompactConfig(base.compact, compactPatch),
      model_map: modelMap,
      scene_map: sceneMap,
      long_context_bytes: longContextBytes
    };
  }

  if (
    Object.hasOwn(patch, "base_url") ||
    Object.hasOwn(patch, "api_key") ||
    Object.hasOwn(patch, "api_key_env") ||
    Object.hasOwn(patch, "extra_headers") ||
    Object.hasOwn(patch, "proxy_url")
  ) {
    const legacy = mergeUpstreamConfig(base.primary, patch);
    const modelMap = mergeClaudeModelMap(base.model_map, modelMapPatch);
    return {
      primary: {
        ...legacy,
        model_override: modelMap.default,
        ...mergePrimaryPolicies(base.primary, patch)
      },
      compact: {
        ...legacy,
        upstream_mode: base.compact.upstream_mode,
        model_override: base.compact.model_override
      },
      model_map: modelMap,
      scene_map: sceneMap,
      long_context_bytes: longContextBytes
    };
  }

  const modelMap = mergeClaudeModelMap(base.model_map, modelMapPatch);
  return {
    primary: {
      ...base.primary,
      model_override: modelMap.default
    },
    compact: { ...base.compact },
    model_map: modelMap,
    scene_map: sceneMap,
    long_context_bytes: longContextBytes
  };
}

function mergeClaudeModelMap(base: ClaudeModelMap, patch: Record<string, unknown>): ClaudeModelMap {
  const next = { ...base };

  for (const role of CLAUDE_MODEL_MAP_ROLES) {
    next[role] = readString(patch[role], next[role]);
  }

  return next;
}

function mergeClaudeSceneMap(base: ClaudeSceneMap, patch: Record<string, unknown>): ClaudeSceneMap {
  const next = { ...base };
  for (const scene of CLAUDE_SCENES) {
    const target = readChild(patch[scene]);
    next[scene] = {
      profile_id: readString(target.profile_id, base[scene].profile_id),
      model: readString(target.model, base[scene].model)
    };
  }
  return next;
}

function mergeClaudeCompactConfig(
  base: CompactGateRuntimeConfig["claude"]["compact"],
  patch: Record<string, unknown>
): CompactGateRuntimeConfig["claude"]["compact"] {
  return {
    ...mergeUpstreamConfig(base, patch),
    upstream_mode: readString(patch.upstream_mode, base.upstream_mode) as CompactUpstreamMode
  };
}
