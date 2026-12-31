import type {
  ConfigProfileScope,
  PublicConfig,
  RouteUrlPresetKind
} from "../../shared/types.js";
import { emptyClaudeModelMap, normalizeClaudeModelMap } from "./model-map.js";
import { emptyClaudeSceneMap, normalizeClaudeSceneMap } from "./claude-scene-map.js";
import {
  modelAccessFromPolicy,
  modelAccessPolicyKey,
  modelAccessToPolicy
} from "./model-access-form.js";
import { admissionFromPolicy, admissionPolicyKey, admissionToPolicy } from "./admission-form.js";
import { rateLimitFromPolicy, rateLimitPolicyKey, rateLimitToPolicy } from "./rate-limit-form.js";
import type { ConfigFormState, ConfigTab, FormKeyPoolEntry, WebSearchFallbackEndpointFormState, WebSearchFallbackFormState } from "./types.js";
import type { OAuthAccountView } from "../../shared/oauth.js";
import { isApiKeyPriority, MAX_API_KEY_PRIORITY } from "../../shared/api-key-priority.js";

const MEBIBYTE = 1024 * 1024;
const GIBIBYTE = 1024 * 1024 * 1024;

// These fields do not select or restate a connection's hidden credentials.
const IMPORT_INDEPENDENT_FIELDS: ReadonlyArray<keyof ConfigFormState> = [
  "listen",
  "primaryModelOverride", "primaryReasoningEffort", "primaryStateDomainId", "primaryStatePortability",
  "codexPrimaryModelAccess", "codexCompactModelAccess", "claudePrimaryModelAccess",
  "upstreamMode", "modelMode", "modelTemplate", "modelOverride", "claudeModelMap",
  "claudeSceneMap", "claudeLongContextBytes",
  "claudeCompactModelOverride", "claudeCompactUpstreamMode", "autoSchedulePrimaryFailover",
  "loggingPersistBody", "loggingKeepRecent", "loggingCaptureDir", "loggingCaptureBodyMaxMiB",
  "loggingCaptureDirMaxGiB", "loggingMaxDatabaseMiB", "webSearchFallback"
];

export const IMPORT_CONNECTION_CONFLICT_MESSAGE = "配置已更新，但连接编辑仍基于旧凭据。输入已保留；请先采用已保存连接，再重新编辑连接。模型和日志编辑会保留。";

export function formAfterConfigConflict(draft: ConfigFormState, baseline: PublicConfig, config: PublicConfig,
  accepted?: { submitted: ConfigFormState; result: PublicConfig; scope?: ConfigProfileScope }
): ConfigFormState {
  // After our override, replay only edits since the click. Hidden-owner conflicts
  // still compare the original baseline to the foreign revision we overrode.
  const original = accepted?.submitted ?? formFromConfig(baseline);
  const result = accepted?.result ?? config;
  const saved = formFromConfig(result);
  const next = formAfterConfigWrite(draft, original, result, "save");
  const routes = [
    ["codexPrimary", baseline.primary, config.primary],
    ["codexCompact", baseline.compact, config.compact],
    ["claudePrimary", baseline.claude.primary, config.claude.primary],
    ["claudeCompact", baseline.claude.compact, config.claude.compact]
  ] as const;
  next.importConnectionConflict = draft.importConnectionConflict || routes.some(([prefix, before, after]) => {
    if (accepted?.scope && !prefix.startsWith(accepted.scope)) return false;
    if (before.connection_revision === after.connection_revision &&
      before.base_url === after.base_url && before.upstream_protocol === after.upstream_protocol) return false;
    return (Object.keys(saved) as Array<keyof ConfigFormState>).some(field =>
      (field.startsWith(prefix) || field === `clear${prefix[0].toUpperCase()}${prefix.slice(1)}ApiKey`) &&
      !IMPORT_INDEPENDENT_FIELDS.includes(field) &&
      JSON.stringify(draft[field]) !== JSON.stringify(original[field]) &&
      JSON.stringify(draft[field]) !== JSON.stringify(saved[field]));
  });
  return next;
}

export function configConnectionsChanged(before: PublicConfig, after: PublicConfig): boolean {
  return before.primary.connection_revision !== after.primary.connection_revision ||
    before.compact.connection_revision !== after.compact.connection_revision ||
    before.claude.primary.connection_revision !== after.claude.primary.connection_revision ||
    before.claude.compact.connection_revision !== after.claude.compact.connection_revision;
}

export function formAfterConfigImport(
  draft: ConfigFormState,
  submittedDraft: ConfigFormState,
  config: PublicConfig
): ConfigFormState {
  return formAfterConfigWrite(draft, submittedDraft, config, "import");
}

export function formAfterConfigWrite(
  draft: ConfigFormState, submittedDraft: ConfigFormState, config: PublicConfig, kind: "save" | "import"
): ConfigFormState {
  const saved = formFromConfig(config);
  const next: Record<string, unknown> = { ...saved };
  for (const field of Object.keys(saved) as Array<keyof ConfigFormState>) {
    if (field === "importConnectionConflict" || JSON.stringify(draft[field]) === JSON.stringify(submittedDraft[field])) continue;
    if (field === "claudeModelMap") {
      next.claudeModelMap = { ...saved.claudeModelMap, ...Object.fromEntries(
        Object.entries(draft.claudeModelMap).filter(([key, value]) => value !== submittedDraft.claudeModelMap[key as keyof typeof draft.claudeModelMap])
      ) };
      continue;
    }
    if (field === "claudeSceneMap") {
      next.claudeSceneMap = mergeSceneMapDraft(saved.claudeSceneMap, draft.claudeSceneMap, submittedDraft.claudeSceneMap);
      continue;
    }
    if (kind === "save" && (field === "codexPrimaryApiKeys" || field === "claudePrimaryApiKeys")) {
      next[field] = replayPoolEdits(draft[field], submittedDraft[field], saved[field]);
      continue;
    }
    next[field] = draft[field];
    // Even an unchanged URL can now own a different secret, invisible to the
    // browser. Keep such edits readable but never silently rebase their keys.
    if (kind === "import" && !IMPORT_INDEPENDENT_FIELDS.includes(field) && JSON.stringify(draft[field]) !== JSON.stringify(saved[field])) {
      next.importConnectionConflict = true;
    }
  }
  return next as ConfigFormState;
}

function replayPoolEdits(draft: FormKeyPoolEntry[], original: FormKeyPoolEntry[], saved: FormKeyPoolEntry[]): FormKeyPoolEntry[] {
  const before = new Map(original.map(row => [row.id, row]));
  const after = new Map(saved.map(row => [row.id, row]));
  const edits = new Map(draft.map(row => [row.id, row]));
  const shared = (id: string) => before.has(id) && after.has(id) && edits.has(id);
  const sharedOrder = (rows: FormKeyPoolEntry[]) => rows.map(row => row.id).filter(shared);
  // Only an explicit reorder overrides the saved order of surviving rows.
  const reordered = JSON.stringify(sharedOrder(draft)) !== JSON.stringify(sharedOrder(original));
  const savedOrder = sharedOrder(saved);
  let index = 0;
  return draft.map(entry => {
    const row = !reordered && shared(entry.id) ? edits.get(savedOrder[index++])! : entry;
    const base = before.get(row.id);
    const current = after.get(row.id);
    if (!base || !current) return row;
    return { ...current, apiKey: row.apiKey === base.apiKey ? current.apiKey : row.apiKey,
      label: row.label === base.label ? current.label : row.label,
      enabled: row.enabled === base.enabled ? current.enabled : row.enabled,
      priority: row.priority === base.priority ? current.priority : row.priority,
      modelAccess: modelAccessPolicyKey(row.modelAccess) === modelAccessPolicyKey(base.modelAccess)
        ? current.modelAccess : row.modelAccess,
      modelOverride: row.modelOverride === base.modelOverride ? current.modelOverride : row.modelOverride,
      admission: admissionPolicyKey(row.admission) === admissionPolicyKey(base.admission)
        ? current.admission : row.admission,
      rateLimit: rateLimitPolicyKey(row.rateLimit) === rateLimitPolicyKey(base.rateLimit)
        ? current.rateLimit : row.rateLimit };
  });
}

function mergeSceneMapDraft(
  saved: ConfigFormState["claudeSceneMap"],
  draft: ConfigFormState["claudeSceneMap"],
  submitted: ConfigFormState["claudeSceneMap"]
): ConfigFormState["claudeSceneMap"] {
  const merged = emptyClaudeSceneMap();
  for (const scene of Object.keys(merged) as Array<keyof typeof merged>) {
    const savedTarget = saved[scene] ?? { profile_id: "", model: "" };
    const draftTarget = draft[scene] ?? { profile_id: "", model: "" };
    const submittedTarget = submitted[scene] ?? { profile_id: "", model: "" };
    merged[scene] = {
      profile_id: draftTarget.profile_id === submittedTarget.profile_id ? savedTarget.profile_id : draftTarget.profile_id,
      model: draftTarget.model === submittedTarget.model ? savedTarget.model : draftTarget.model
    };
  }
  return merged;
}

export function adoptImportedConnections(draft: ConfigFormState, config: PublicConfig): ConfigFormState {
  const next: Record<string, unknown> = { ...formFromConfig(config) };
  for (const field of IMPORT_INDEPENDENT_FIELDS) next[field] = draft[field];
  return next as ConfigFormState;
}

function assertImportResolved(form: ConfigFormState): void {
  if (form.importConnectionConflict) throw new Error(IMPORT_CONNECTION_CONFLICT_MESSAGE);
}

/**
 * The form fields a profile save for each scope actually persists, mirroring
 * `extractScopedProfileConfig` on the server: `primary` + `compact` for codex,
 * `claude` for claude. Everything outside the list — logging, failover, and the
 * other scope's routes — is only ever written by `PATCH /api/config`.
 */
const SCOPED_PROFILE_FORM_FIELDS: Record<ConfigProfileScope, ReadonlyArray<keyof ConfigFormState>> = {
  codex: [
    "codexPrimaryBaseUrl",
    "codexPrimaryOAuthAccountId",
    "codexPrimaryApiKey",
    "codexPrimaryApiKeyPriority",
    "clearCodexPrimaryApiKey",
    "codexPrimaryCredentialPresetId",
    "codexPrimaryUpstreamProtocol",
    // The key pool round-trips like everything else here: `extractScopedProfileConfig`
    // spreads the whole `primary` object, so a profile stores its pool, its strategy,
    // and its reserve. Leaving these out meant a switch kept the *previous* profile's
    // rows in the draft, the save bar stayed dirty forever because the dirty check
    // compares tails, and the next plain save forwarded the old ids with no secret —
    // `mergeApiKeys` resolves plaintext by id, so unknown ids collapsed to "" and the
    // activated profile's real credentials were replaced by empty entries.
    "codexPrimaryApiKeys",
    "codexPrimaryKeyStrategy",
    "codexPrimaryRotationOptOut",
    "codexPrimaryStickyReserveSeconds",
    "codexPrimaryModelAccess",
    "primaryModelOverride",
    "primaryReasoningEffort",
    "primaryStateDomainId",
    "codexCompactBaseUrl",
    "codexCompactOAuthAccountId",
    "codexCompactApiKey",
    "clearCodexCompactApiKey",
    "codexCompactCredentialPresetId",
    "codexCompactUpstreamProtocol",
    "codexCompactModelAccess",
    "upstreamMode",
    "modelMode",
    "modelTemplate",
    "modelOverride"
  ],
  claude: [
    "claudePrimaryBaseUrl",
    "claudePrimaryOAuthAccountId",
    "claudePrimaryApiKey",
    "claudePrimaryApiKeyPriority",
    "clearClaudePrimaryApiKey",
    "claudePrimaryCredentialPresetId",
    "claudePrimaryUpstreamProtocol",
    "claudePrimaryApiKeys",
    "claudePrimaryKeyStrategy",
    "claudePrimaryRotationOptOut",
    "claudePrimaryStickyReserveSeconds",
    "claudePrimaryModelAccess",
    "claudeModelMap",
    "claudeSceneMap",
    "claudeLongContextBytes",
    "claudeCompactBaseUrl",
    "claudeCompactOAuthAccountId",
    "claudeCompactApiKey",
    "clearClaudeCompactApiKey",
    "claudeCompactCredentialPresetId",
    "claudeCompactUpstreamProtocol",
    "claudeCompactModelOverride",
    "claudeCompactUpstreamMode"
  ]
};

/**
 * Adopt the server's answer for the slice a profile save just persisted while
 * leaving every other draft field alone. Rebuilding the whole form from the
 * response would silently revert edits that save never carried. Applying a saved
 * profile deliberately replaces its slice; saving it replays only subsequent edits.
 */
export function formAfterScopedProfileChange(
  draft: ConfigFormState,
  config: PublicConfig,
  scope: ConfigProfileScope,
  submittedDraft: ConfigFormState = draft,
  baseline?: PublicConfig
): ConfigFormState {
  const fields = SCOPED_PROFILE_FORM_FIELDS[scope];
  const saved = submittedDraft === draft ? formFromConfig(config) : baseline
    ? formAfterConfigConflict(draft, baseline, config, { submitted: submittedDraft, result: config, scope })
    : formAfterConfigWrite(draft, submittedDraft, config, "save");
  const next: Record<string, unknown> = { ...draft, importConnectionConflict: draft.importConnectionConflict || saved.importConnectionConflict };
  for (const field of fields) {
    next[field] = saved[field];
  }
  return next as ConfigFormState;
}

export function emptyForm(): ConfigFormState {
  return {
    importConnectionConflict: false,
    listen: "127.0.0.1:7865",
    codexPrimaryBaseUrl: "",
    codexPrimaryOAuthAccountId: "",
    codexPrimaryApiKey: "",
    codexPrimaryApiKeyPriority: 0,
    clearCodexPrimaryApiKey: false,
    codexPrimaryCredentialPresetId: "",
    codexPrimaryUpstreamProtocol: "openai_responses",
    primaryModelOverride: "",
    primaryReasoningEffort: "",
    primaryStateDomainId: "",
    primaryStatePortability: "recover_on_error",
    codexPrimaryApiKeys: [],
    codexPrimaryKeyStrategy: "fill_first",
    codexPrimaryRotationOptOut: false,
    codexPrimaryStickyReserveSeconds: 0,
    codexPrimaryModelAccess: null,
    codexCompactBaseUrl: "",
    codexCompactOAuthAccountId: "",
    codexCompactApiKey: "",
    clearCodexCompactApiKey: false,
    codexCompactCredentialPresetId: "",
    codexCompactUpstreamProtocol: "openai_responses",
    codexCompactModelAccess: null,
    claudePrimaryBaseUrl: "",
    claudePrimaryOAuthAccountId: "",
    claudePrimaryApiKey: "",
    claudePrimaryApiKeyPriority: 0,
    clearClaudePrimaryApiKey: false,
    claudePrimaryCredentialPresetId: "",
    claudePrimaryUpstreamProtocol: "anthropic_messages",
    claudePrimaryApiKeys: [],
    claudePrimaryKeyStrategy: "fill_first",
    claudePrimaryRotationOptOut: false,
    claudePrimaryStickyReserveSeconds: 0,
    claudePrimaryModelAccess: null,
    claudeModelMap: emptyClaudeModelMap(),
    claudeSceneMap: emptyClaudeSceneMap(),
    claudeLongContextBytes: 0,
    claudeCompactBaseUrl: "",
    claudeCompactOAuthAccountId: "",
    claudeCompactApiKey: "",
    clearClaudeCompactApiKey: false,
    claudeCompactCredentialPresetId: "",
    claudeCompactUpstreamProtocol: "anthropic_messages",
    claudeCompactModelOverride: "",
    claudeCompactUpstreamMode: "primary",
    upstreamMode: "split",
    modelMode: "linked",
    modelTemplate: "{model}-openai-compact",
    modelOverride: "",
    autoSchedulePrimaryFailover: true,
    timeoutPrimaryMs: 120_000,
    timeoutCompactMs: 900_000,
    timeoutClaudeMs: 900_000,
    loggingPersistBody: false,
    loggingKeepRecent: 200,
    loggingCaptureDir: "",
    loggingCaptureBodyMaxMiB: 1,
    loggingCaptureDirMaxGiB: 20,
    loggingMaxDatabaseMiB: 1024,
    webSearchFallback: emptyWebSearchFallback()
  };
}

export function formFromConfig(config: PublicConfig): ConfigFormState {
  return {
    importConnectionConflict: false,
    listen: config.listen,
    codexPrimaryBaseUrl: config.primary.base_url,
    codexPrimaryOAuthAccountId: config.primary.oauth_account_id ?? "",
    codexPrimaryApiKey: "",
    codexPrimaryApiKeyPriority: config.primary.api_key_priority ?? 0,
    clearCodexPrimaryApiKey: false,
    codexPrimaryCredentialPresetId: "",
    codexPrimaryUpstreamProtocol: config.primary.upstream_protocol,
    primaryModelOverride: config.primary.model_override ?? "",
    primaryReasoningEffort: config.primary.reasoning_effort,
    primaryStateDomainId: config.primary.state_domain_id,
    // Pool entries keep their saved ids — the server merge matches on id to
    // inherit the stored plaintext, which the public config never returns.
    codexPrimaryApiKeys: (config.primary.api_keys ?? []).map((key) => ({
      id: key.id,
      label: key.label,
      apiKey: "",
      enabled: key.enabled,
      priority: key.priority ?? 0,
      tail: key.tail,
      ...(key.model_access ? { modelAccess: modelAccessFromPolicy(key.model_access) } : {}),
      ...(key.model_override ? { modelOverride: key.model_override } : {}),
      ...(key.admission ? { admission: admissionFromPolicy(key.admission) } : {}),
      ...(key.rate_limit ? { rateLimit: rateLimitFromPolicy(key.rate_limit) } : {})
    })),
    codexPrimaryKeyStrategy: config.primary.key_strategy ?? "fill_first",
    codexPrimaryRotationOptOut: config.primary.rotation_opt_out,
    codexPrimaryStickyReserveSeconds: config.primary.sticky_reserve_seconds ?? 0,
    codexPrimaryModelAccess: modelAccessFromPolicy(config.primary.model_access),
    primaryStatePortability: config.primary_failover.state_portability,
    codexCompactBaseUrl: config.compact.base_url,
    codexCompactOAuthAccountId: config.compact.oauth_account_id ?? "",
    codexCompactApiKey: "",
    clearCodexCompactApiKey: false,
    codexCompactCredentialPresetId: "",
    codexCompactUpstreamProtocol: config.compact.upstream_protocol,
    codexCompactModelAccess: modelAccessFromPolicy(config.compact.model_access),
    claudePrimaryBaseUrl: config.claude.primary.base_url,
    claudePrimaryOAuthAccountId: config.claude.primary.oauth_account_id ?? "",
    claudePrimaryApiKey: "",
    claudePrimaryApiKeyPriority: config.claude.primary.api_key_priority ?? 0,
    clearClaudePrimaryApiKey: false,
    claudePrimaryCredentialPresetId: "",
    claudePrimaryUpstreamProtocol: config.claude.primary.upstream_protocol,
    claudePrimaryApiKeys: (config.claude.primary.api_keys ?? []).map((key) => ({
      id: key.id,
      label: key.label,
      apiKey: "",
      enabled: key.enabled,
      priority: key.priority ?? 0,
      tail: key.tail,
      ...(key.model_access ? { modelAccess: modelAccessFromPolicy(key.model_access) } : {}),
      ...(key.model_override ? { modelOverride: key.model_override } : {}),
      ...(key.admission ? { admission: admissionFromPolicy(key.admission) } : {}),
      ...(key.rate_limit ? { rateLimit: rateLimitFromPolicy(key.rate_limit) } : {})
    })),
    claudePrimaryKeyStrategy: config.claude.primary.key_strategy ?? "fill_first",
    claudePrimaryRotationOptOut: config.claude.primary.rotation_opt_out,
    claudePrimaryStickyReserveSeconds: config.claude.primary.sticky_reserve_seconds ?? 0,
    claudePrimaryModelAccess: modelAccessFromPolicy(config.claude.primary.model_access),
    claudeModelMap: normalizeClaudeModelMap(config.claude.model_map),
    claudeSceneMap: normalizeClaudeSceneMap(config.claude.scene_map),
    claudeLongContextBytes: config.claude.long_context_bytes,
    claudeCompactBaseUrl: config.claude.compact.base_url,
    claudeCompactOAuthAccountId: config.claude.compact.oauth_account_id ?? "",
    claudeCompactApiKey: "",
    clearClaudeCompactApiKey: false,
    claudeCompactCredentialPresetId: "",
    claudeCompactUpstreamProtocol: config.claude.compact.upstream_protocol,
    claudeCompactModelOverride: config.claude.compact.model_override,
    claudeCompactUpstreamMode: readUpstreamMode(config.claude.compact.upstream_mode, "primary"),
    upstreamMode: readUpstreamMode(config.compact.upstream_mode, "split"),
    modelMode: config.compact.model_mode,
    modelTemplate: config.compact.model_template,
    modelOverride: config.compact.model_override,
    autoSchedulePrimaryFailover: config.primary_failover.auto_schedule,
    timeoutPrimaryMs: config.timeouts.primary_ms,
    timeoutCompactMs: config.timeouts.compact_ms,
    timeoutClaudeMs: config.timeouts.claude_ms,
    loggingPersistBody: config.logging.persist_body,
    loggingKeepRecent: config.logging.keep_recent,
    loggingCaptureDir: config.logging.capture_dir ?? "",
    loggingCaptureBodyMaxMiB: config.logging.capture_body_max_bytes / MEBIBYTE,
    loggingCaptureDirMaxGiB: config.logging.capture_dir_max_bytes / GIBIBYTE,
    loggingMaxDatabaseMiB: config.logging.max_database_bytes / MEBIBYTE,
    webSearchFallback: webSearchFallbackFromConfig(config.web_search_fallback)
  };
}

export function formToPatch(form: ConfigFormState) {
  assertImportResolved(form);
  return {
    listen: form.listen.trim(),
    ...codexProfilePatch(form),
    ...claudeProfilePatch(form),
    primary_failover: {
      auto_schedule: form.autoSchedulePrimaryFailover,
      state_portability: form.primaryStatePortability
    },
    timeouts: {
      primary_ms: boundedTimeoutMs(form.timeoutPrimaryMs),
      compact_ms: boundedTimeoutMs(form.timeoutCompactMs),
      claude_ms: boundedTimeoutMs(form.timeoutClaudeMs)
    },
    logging: {
      persist_body: form.loggingPersistBody,
      keep_recent: boundedKeepRecent(form.loggingKeepRecent),
      capture_dir: normalizedCaptureDir(form.loggingCaptureDir),
      capture_body_max_bytes: bytesFromUnit(form.loggingCaptureBodyMaxMiB, MEBIBYTE),
      capture_dir_max_bytes: bytesFromUnit(form.loggingCaptureDirMaxGiB, GIBIBYTE),
      max_database_bytes: bytesFromUnit(form.loggingMaxDatabaseMiB, MEBIBYTE)
    },
    web_search_fallback: webSearchFallbackPatch(form.webSearchFallback)
  };
}

export function formToProfilePatch(form: ConfigFormState, scope: ConfigProfileScope) {
  assertImportResolved(form);
  return scope === "codex" ? codexProfilePatch(form) : claudeProfilePatch(form);
}

function codexProfilePatch(form: ConfigFormState) {
  const primary = {
    base_url: form.codexPrimaryBaseUrl,
    ...credentialPresetPatch(form.codexPrimaryCredentialPresetId),
    ...apiKeyPatch(form.codexPrimaryApiKey, form.clearCodexPrimaryApiKey),
    api_key_priority: apiKeyPriority(form.codexPrimaryApiKeyPriority, "Codex 直填密钥"),
    ...oauthCredentialDraft(form.codexPrimaryOAuthAccountId),
    oauth_account_id: form.codexPrimaryOAuthAccountId || null,
    model_override: form.primaryModelOverride,
    upstream_protocol: form.codexPrimaryUpstreamProtocol,
    reasoning_effort: form.primaryReasoningEffort,
    state_domain_id: form.primaryStateDomainId,
    key_strategy: form.codexPrimaryKeyStrategy,
    rotation_opt_out: form.codexPrimaryRotationOptOut,
    sticky_reserve_seconds: boundedStickyReserve(form.codexPrimaryStickyReserveSeconds),
    model_access: modelAccessToPolicy(form.codexPrimaryModelAccess),
    // A typed secret travels; an empty one means "keep the stored value", which
    // the server inherits by id. Deleting every row clears the pool outright.
    api_keys: form.codexPrimaryApiKeys.map((entry) => ({
      id: entry.id,
      label: entry.label,
      enabled: entry.enabled,
      priority: apiKeyPriority(entry.priority, `Codex 密钥 ${entry.label || entry.id}`),
      ...(entry.modelAccess !== undefined ? { model_access: modelAccessToPolicy(entry.modelAccess) } : {}),
      ...(entry.modelOverride !== undefined ? { model_override: entry.modelOverride.trim() } : {}),
      ...(entry.admission !== undefined ? { admission: admissionToPolicy(entry.admission) } : {}),
      ...(entry.rateLimit !== undefined ? { rate_limit: rateLimitToPolicy(entry.rateLimit) } : {}),
      ...(entry.apiKey.trim().length > 0 ? { api_key: entry.apiKey.trim() } : {})
    }))
  };
  const compact = {
    base_url: form.codexCompactBaseUrl,
    ...credentialPresetPatch(form.codexCompactCredentialPresetId),
    ...apiKeyPatch(form.codexCompactApiKey, form.clearCodexCompactApiKey),
    ...oauthCredentialDraft(form.codexCompactOAuthAccountId),
    oauth_account_id: form.codexCompactOAuthAccountId || null,
    upstream_mode: form.upstreamMode,
    model_mode: form.modelMode,
    model_template: form.modelTemplate,
    model_override: form.modelOverride,
    upstream_protocol: form.codexCompactUpstreamProtocol,
    model_access: modelAccessToPolicy(form.codexCompactModelAccess)
  };
  return { primary, compact };
}

function claudeProfilePatch(form: ConfigFormState) {
  const claudeModelMap = normalizeClaudeModelMap(form.claudeModelMap);
  const claude = {
    primary: {
      base_url: form.claudePrimaryBaseUrl,
      ...credentialPresetPatch(form.claudePrimaryCredentialPresetId),
      ...apiKeyPatch(form.claudePrimaryApiKey, form.clearClaudePrimaryApiKey),
      api_key_priority: apiKeyPriority(form.claudePrimaryApiKeyPriority, "Claude 直填密钥"),
      ...oauthCredentialDraft(form.claudePrimaryOAuthAccountId),
      oauth_account_id: form.claudePrimaryOAuthAccountId || null,
      model_override: claudeModelMap.default,
      upstream_protocol: form.claudePrimaryUpstreamProtocol,
      key_strategy: form.claudePrimaryKeyStrategy,
      rotation_opt_out: form.claudePrimaryRotationOptOut,
      sticky_reserve_seconds: boundedStickyReserve(form.claudePrimaryStickyReserveSeconds),
      model_access: modelAccessToPolicy(form.claudePrimaryModelAccess),
      api_keys: form.claudePrimaryApiKeys.map((entry) => ({
        id: entry.id,
        label: entry.label,
        enabled: entry.enabled,
        priority: apiKeyPriority(entry.priority, `Claude 密钥 ${entry.label || entry.id}`),
        ...(entry.modelAccess !== undefined ? { model_access: modelAccessToPolicy(entry.modelAccess) } : {}),
        ...(entry.modelOverride !== undefined ? { model_override: entry.modelOverride.trim() } : {}),
        ...(entry.admission !== undefined ? { admission: admissionToPolicy(entry.admission) } : {}),
        ...(entry.rateLimit !== undefined ? { rate_limit: rateLimitToPolicy(entry.rateLimit) } : {}),
        ...(entry.apiKey.trim().length > 0 ? { api_key: entry.apiKey.trim() } : {})
      }))
    },
    model_map: claudeModelMap,
    scene_map: normalizeClaudeSceneMap(form.claudeSceneMap),
    long_context_bytes: boundedLongContextBytes(form.claudeLongContextBytes),
    compact: {
      base_url: form.claudeCompactBaseUrl,
      ...credentialPresetPatch(form.claudeCompactCredentialPresetId),
      ...apiKeyPatch(form.claudeCompactApiKey, form.clearClaudeCompactApiKey),
      ...oauthCredentialDraft(form.claudeCompactOAuthAccountId),
      oauth_account_id: form.claudeCompactOAuthAccountId || null,
      upstream_mode: form.claudeCompactUpstreamMode,
      model_override: form.claudeCompactModelOverride,
      upstream_protocol: form.claudeCompactUpstreamProtocol
    }
  };

  return { claude };
}

export function isFormDirty(config: PublicConfig, form: ConfigFormState): boolean {
  return changedFormFields(config, form).length > 0;
}

/** Fields edited in the model workspace rather than the routes workspace. */
const MODEL_TAB_FIELDS: ReadonlySet<keyof ConfigFormState> = new Set([
  "primaryModelOverride",
  "primaryReasoningEffort",
  "modelMode",
  "modelTemplate",
  "modelOverride",
  "claudeModelMap",
  "claudeCompactModelOverride"
]);

export const CONFIG_FIELD_LABELS: Record<keyof ConfigFormState, string> = {
  importConnectionConflict: "导入连接冲突",
  listen: "服务监听地址",
  codexPrimaryBaseUrl: "Codex 主路由基础地址",
  codexPrimaryOAuthAccountId: "Codex 主路由 OAuth 账号",
  codexPrimaryApiKey: "Codex 主路由访问密钥",
  codexPrimaryApiKeyPriority: "Codex 主路由凭据优先级",
  clearCodexPrimaryApiKey: "清除 Codex 主路由已保存密钥",
  codexPrimaryCredentialPresetId: "Codex 主路由凭据预设",
  codexPrimaryUpstreamProtocol: "Codex 主路由上游格式",
  primaryModelOverride: "Primary 模型覆盖",
  primaryReasoningEffort: "Primary 推理强度",
  primaryStateDomainId: "Primary 状态域 ID",
  primaryStatePortability: "状态可移植策略",
  codexPrimaryApiKeys: "Codex 主路由 API Key 池",
  codexPrimaryKeyStrategy: "Codex 主路由轮转策略",
  codexPrimaryRotationOptOut: "Codex 主路由固定首个密钥",
  codexPrimaryStickyReserveSeconds: "Codex 主路由粘性保留秒数",
  codexPrimaryModelAccess: "Codex 主路由模型访问",
  codexCompactBaseUrl: "Codex 压缩路由基础地址",
  codexCompactOAuthAccountId: "Codex 压缩路由 OAuth 账号",
  codexCompactApiKey: "Codex 压缩路由访问密钥",
  clearCodexCompactApiKey: "清除 Codex 压缩路由已保存密钥",
  codexCompactCredentialPresetId: "Codex 压缩路由凭据预设",
  codexCompactUpstreamProtocol: "Codex 压缩路由上游格式",
  codexCompactModelAccess: "Codex 压缩路由模型访问",
  claudePrimaryBaseUrl: "Claude 主路由基础地址",
  claudePrimaryOAuthAccountId: "Claude 主路由 OAuth 账号",
  claudePrimaryApiKey: "Claude 主路由访问密钥",
  claudePrimaryApiKeyPriority: "Claude 主路由凭据优先级",
  clearClaudePrimaryApiKey: "清除 Claude 主路由已保存密钥",
  claudePrimaryCredentialPresetId: "Claude 主路由凭据预设",
  claudePrimaryUpstreamProtocol: "Claude 主路由上游格式",
  claudePrimaryApiKeys: "Claude 主路由 API Key 池",
  claudePrimaryKeyStrategy: "Claude 主路由轮转策略",
  claudePrimaryRotationOptOut: "Claude 主路由固定首个密钥",
  claudePrimaryStickyReserveSeconds: "Claude 主路由粘性保留秒数",
  claudePrimaryModelAccess: "Claude 主路由模型访问",
  claudeModelMap: "Claude 模型映射",
  claudeSceneMap: "Claude 场景路由",
  claudeLongContextBytes: "Claude 长上下文阈值",
  claudeCompactBaseUrl: "Claude 压缩路由基础地址",
  claudeCompactOAuthAccountId: "Claude 压缩路由 OAuth 账号",
  claudeCompactApiKey: "Claude 压缩路由访问密钥",
  clearClaudeCompactApiKey: "清除 Claude 压缩路由已保存密钥",
  claudeCompactCredentialPresetId: "Claude 压缩路由凭据预设",
  claudeCompactUpstreamProtocol: "Claude 压缩路由上游格式",
  claudeCompactModelOverride: "Claude 压缩路由模型覆盖",
  claudeCompactUpstreamMode: "Claude 压缩路由模式",
  upstreamMode: "Codex 压缩模式",
  modelMode: "压缩模型联动模式",
  modelTemplate: "压缩模型联动模板",
  modelOverride: "压缩目标模型",
  autoSchedulePrimaryFailover: "Primary 自动故障转移",
  timeoutPrimaryMs: "Codex 主路由超时 (ms)",
  timeoutCompactMs: "Codex 压缩超时 (ms)",
  timeoutClaudeMs: "Claude 路由超时 (ms)",
  loggingPersistBody: "日志存储模式",
  loggingKeepRecent: "每页日志条数",
  loggingCaptureDir: "抓包目录",
  loggingCaptureBodyMaxMiB: "单段正文上限",
  loggingCaptureDirMaxGiB: "抓包目录上限",
  loggingMaxDatabaseMiB: "SQLite 上限",
  webSearchFallback: "搜索回退配置"
};

export interface ConfigFieldChangeGroup {
  tab: ConfigTab;
  label: string;
  fields: string[];
}

const CONFIG_CHANGE_TABS: ReadonlyArray<{ tab: ConfigTab; label: string }> = [
  { tab: "routes", label: "连接与路由" },
  { tab: "model", label: "模型" },
  { tab: "search", label: "搜索回退" },
  { tab: "logging", label: "日志存储" }
];

function configTabForField(key: keyof ConfigFormState): ConfigTab {
  if (key === "webSearchFallback") return "search";
  if (key.startsWith("logging")) return "logging";
  if (MODEL_TAB_FIELDS.has(key)) return "model";
  return "routes";
}

/**
 * Which config tabs currently hold unsaved draft edits. Profiles and portable
 * tabs manage their own flows; every changed form field maps to exactly one of
 * the four editable form tabs, with unknown connection fields falling back to
 * routes so a future field cannot silently lose its indicator.
 */
export function changedConfigTabs(config: PublicConfig, form: ConfigFormState): ConfigTab[] {
  const dirty = new Set<ConfigTab>();
  for (const key of changedFormFields(config, form)) {
    if (key === "importConnectionConflict") continue;
    dirty.add(configTabForField(key));
  }
  return CONFIG_CHANGE_TABS.map((item) => item.tab).filter((tab) => dirty.has(tab));
}

/** Human-readable field labels grouped by the tab that owns each edit. */
export function changedConfigFieldGroups(config: PublicConfig, form: ConfigFormState): ConfigFieldChangeGroup[] {
  const fieldsByTab = new Map<ConfigTab, string[]>();
  for (const key of changedFormFields(config, form)) {
    if (key === "importConnectionConflict") continue;
    const tab = configTabForField(key);
    const labels = fieldsByTab.get(tab) ?? [];
    const label = CONFIG_FIELD_LABELS[key] ?? String(key);
    if (!labels.includes(label)) labels.push(label);
    fieldsByTab.set(tab, labels);
  }
  return CONFIG_CHANGE_TABS.flatMap(({ tab, label }) => {
    const fields = fieldsByTab.get(tab);
    return fields ? [{ tab, label, fields }] : [];
  });
}

export function changedConfigAreas(config: PublicConfig, form: ConfigFormState): string[] {
  const changed = changedFormFields(config, form);
  const areas: string[] = [];
  if (changed.some((key) => SCOPED_PROFILE_FORM_FIELDS.codex.includes(key))) areas.push("Codex");
  if (changed.some((key) => SCOPED_PROFILE_FORM_FIELDS.claude.includes(key))) areas.push("Claude");
  if (changed.some((key) => key === "primaryStatePortability" || key === "autoSchedulePrimaryFailover")) {
    areas.push("路由策略");
  }
  if (changed.some((key) => key.startsWith("timeout"))) areas.push("请求超时");
  if (changed.includes("listen")) areas.push("服务监听");
  if (changed.some((key) => key.startsWith("logging"))) areas.push("日志存储");
  if (changed.some((key) => key === "webSearchFallback")) areas.push("搜索回退");
  return areas;
}

export function renderLinkedModel(model: string, template: string): string {
  return template.replaceAll("{model}", model || "model");
}

function readUpstreamMode(value: unknown, fallback: "split" | "primary"): "split" | "primary" {
  return value === "split" || value === "primary" ? value : fallback;
}

function draftComparisonState(form: ConfigFormState) {
  return {
    ...form,
    listen: form.listen.trim(),
    codexPrimaryApiKey: normalizedApiKey(form.codexPrimaryApiKey),
    codexPrimaryApiKeyPriority: form.codexPrimaryApiKeyPriority === "" ? 0 : form.codexPrimaryApiKeyPriority,
    codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => [
      entry.id,
      entry.label,
      entry.apiKey,
      entry.enabled,
      entry.priority === "" ? 0 : entry.priority,
      entry.tail,
      modelAccessPolicyKey(entry.modelAccess),
      entry.modelOverride ?? "",
      admissionPolicyKey(entry.admission),
      rateLimitPolicyKey(entry.rateLimit)
    ]),
    codexPrimaryModelAccess: modelAccessPolicyKey(form.codexPrimaryModelAccess),
    codexCompactApiKey: normalizedApiKey(form.codexCompactApiKey),
    codexCompactModelAccess: modelAccessPolicyKey(form.codexCompactModelAccess),
    claudePrimaryApiKey: normalizedApiKey(form.claudePrimaryApiKey),
    claudePrimaryApiKeyPriority: form.claudePrimaryApiKeyPriority === "" ? 0 : form.claudePrimaryApiKeyPriority,
    claudePrimaryApiKeys: form.claudePrimaryApiKeys.map((entry) => [
      entry.id,
      entry.label,
      entry.apiKey,
      entry.enabled,
      entry.priority === "" ? 0 : entry.priority,
      entry.tail,
      modelAccessPolicyKey(entry.modelAccess),
      entry.modelOverride ?? "",
      admissionPolicyKey(entry.admission),
      rateLimitPolicyKey(entry.rateLimit)
    ]),
    claudePrimaryModelAccess: modelAccessPolicyKey(form.claudePrimaryModelAccess),
    claudeModelMap: normalizeClaudeModelMap(form.claudeModelMap),
    claudeSceneMap: normalizeClaudeSceneMap(form.claudeSceneMap),
    claudeLongContextBytes: form.claudeLongContextBytes === "" ? 0 : form.claudeLongContextBytes,
    claudeCompactApiKey: normalizedApiKey(form.claudeCompactApiKey),
    loggingCaptureDir: normalizedCaptureDir(form.loggingCaptureDir),
    webSearchFallback: normalizedWebSearchFallback(form.webSearchFallback)
  };
}

function changedFormFields(config: PublicConfig, form: ConfigFormState): Array<keyof ConfigFormState> {
  const current = draftComparisonState(formFromConfig(config));
  const draft = draftComparisonState(form);
  return (Object.keys(current) as Array<keyof ConfigFormState>)
    .filter(key => JSON.stringify(current[key]) !== JSON.stringify(draft[key]));
}

function apiKeyPatch(value: string, shouldClear: boolean): { api_key?: string } {
  if (shouldClear) {
    return { api_key: "" };
  }

  const apiKey = normalizedApiKey(value);
  return apiKey.length > 0 ? { api_key: apiKey } : {};
}

function apiKeyPriority(value: number | "", label: string): number {
  const priority = value === "" ? 0 : value;
  if (!isApiKeyPriority(priority)) {
    throw new Error(`${label}优先级须为 0–${MAX_API_KEY_PRIORITY} 的整数。`);
  }
  return priority;
}

function oauthCredentialDraft(id: string) {
  return { oauth_account_id: id || undefined, ...(id ? { api_key: "", api_key_env: "", api_keys: [] } : {}) };
}

export function formWithOAuthAccount(form: ConfigFormState, kind: RouteUrlPresetKind, account: OAuthAccountView | null): ConfigFormState {
  const prefix = { codex_primary: "codexPrimary", codex_compact: "codexCompact", claude_primary: "claudePrimary", claude_compact: "claudeCompact" }[kind];
  return {
    ...form,
    [`${prefix}OAuthAccountId`]: account?.id ?? "",
    [`${prefix}ApiKey`]: "",
    [`clear${prefix[0].toUpperCase()}${prefix.slice(1)}ApiKey`]: false,
    [`${prefix}CredentialPresetId`]: "",
    ...(account ? {
      [`${prefix}BaseUrl`]: account.base_url,
      [`${prefix}UpstreamProtocol`]: account.upstream_protocol,
      ...(kind.endsWith("primary") ? { [`${prefix}ApiKeys`]: [], [`${prefix}ApiKeyPriority`]: 0, [`${prefix}RotationOptOut`]: true } : {})
    } : {})
  };
}

function credentialPresetPatch(value: string): { credential_preset_id?: string } {
  const presetId = value.trim();
  return presetId.length > 0 ? { credential_preset_id: presetId } : {};
}

function normalizedApiKey(value: string): string {
  return value.trim();
}

function normalizedCaptureDir(value: string): string | null {
  const captureDir = value.trim();
  return captureDir.length > 0 ? captureDir : null;
}

/**
 * Omitted rather than clamped when the box holds no usable number.
 *
 * An emptied `<input type="number">` reads as `""` and `Number("")` is 0, which
 * the server rejects for every one of these limits — so sending it verbatim
 * would fail the *whole* PATCH over a field the operator was not editing. But
 * clamping to the legal floor was far worse than that: 1 byte passes validation,
 * and `RequestLogger.configure` then prunes the entire log history and capture
 * directory to honour it, reporting a successful save. Omitting the key means
 * "unchanged", which is what a blank box actually expresses. Deciding it here
 * rather than in the input keeps clear-and-retype working: forcing the minimum
 * into the box left a leading digit that silently multiplied the next keystroke.
 */
function boundedTimeoutMs(value: number): number | undefined {
  return Number.isFinite(value) && value >= 1
    ? Math.min(2_147_483_647, Math.round(value))
    : undefined;
}

function bytesFromUnit(value: number, unitBytes: number): number | undefined {
  return Number.isFinite(value) && value > 0
    ? Math.max(1, Math.round(value * unitBytes))
    : undefined;
}

/**
 * Bounded at both ends, because the server rejects the whole patch outside 1—2000
 * and the box advertises `max="2000"` that nothing enforced: the page has no
 * `<form>`, so HTML5 constraint validation never runs. Clamping down to the
 * advertised ceiling honours "as many as possible" instead of discarding every
 * other edit in the draft along with it.
 */
function boundedKeepRecent(value: number): number | undefined {
  return Number.isFinite(value) && value >= 1
    ? Math.min(2_000, Math.round(value))
    : undefined;
}

/**
 * Same reasoning as `boundedKeepRecent`, for the same reason: the number input
 * advertises `min={0} max={86400}` that nothing enforces, and the server rejects
 * the *whole* PATCH on a bad value, so one stray digit here discarded every other
 * edit in the draft with an error naming a field the user may have forgotten
 * touching. Clamping keeps the rest of the save.
 *
 * `undefined` for a blank box rather than 0: `Number("")` is 0, and 0 disables the
 * sticky zone outright. Silently turning a feature off is not what clearing a box
 * means, so the field is omitted and the stored value stands.
 */
function boundedLongContextBytes(value: number | ""): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(104_857_600, Math.max(0, Math.round(value)))
    : 0;
}

function boundedStickyReserve(value: number): number | undefined {
  return Number.isFinite(value) && value >= 0
    ? Math.min(86_400, Math.round(value))
    : undefined;
}

function emptyWebSearchFallback(): WebSearchFallbackFormState {
  return {
    enabled: false,
    onError: "unsupported",
    maxSearches: 4,
    mysearch: { url: "", authorizationEnv: "", toolName: "search" },
    tavily: { url: "", authorizationEnv: "", toolName: "tavily_search" }
  };
}

function webSearchFallbackFromConfig(config: PublicConfig["web_search_fallback"]): WebSearchFallbackFormState {
  const defaults = emptyWebSearchFallback();
  if (!config) return defaults;
  return {
    // A stored block with both URLs empty is already inactive.
    enabled: Boolean(config.mysearch.url || config.tavily.url),
    onError: config.on_error ?? defaults.onError,
    maxSearches: config.max_searches ?? defaults.maxSearches,
    mysearch: { url: config.mysearch.url, authorizationEnv: config.mysearch.authorization_env, toolName: config.mysearch.tool_name },
    tavily: { url: config.tavily.url, authorizationEnv: config.tavily.authorization_env, toolName: config.tavily.tool_name }
  };
}

function normalizeWebSearchEndpoint(endpoint: WebSearchFallbackEndpointFormState): WebSearchFallbackEndpointFormState {
  return { url: endpoint.url.trim(), authorizationEnv: endpoint.authorizationEnv.trim(), toolName: endpoint.toolName.trim() };
}

function normalizedWebSearchFallback(fallback: WebSearchFallbackFormState): WebSearchFallbackFormState {
  return { ...fallback, mysearch: normalizeWebSearchEndpoint(fallback.mysearch), tavily: normalizeWebSearchEndpoint(fallback.tavily) };
}

function webSearchFallbackPatch(fallback: WebSearchFallbackFormState) {
  if (!fallback.enabled) return null;
  const { mysearch, tavily } = normalizedWebSearchFallback(fallback);
  // The server treats both-empty as inactive; refusing here keeps the switch honest.
  if (!mysearch.url && !tavily.url) {
    throw new Error("启用搜索回退前，请至少填写 MySearch 或 Tavily 的 MCP 端点 URL。");
  }
  const maxSearches = boundedMaxSearches(fallback.maxSearches);
  return {
    mysearch: { url: mysearch.url, authorization_env: mysearch.authorizationEnv, tool_name: mysearch.toolName || "search" },
    tavily: { url: tavily.url, authorization_env: tavily.authorizationEnv, tool_name: tavily.toolName || "tavily_search" },
    on_error: fallback.onError,
    ...(maxSearches === undefined ? {} : { max_searches: maxSearches })
  };
}

/** Clamped like `boundedKeepRecent`: the box advertises 1–16 but nothing enforces it. */
function boundedMaxSearches(value: number | ""): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.min(16, Math.round(value))
    : undefined;
}
