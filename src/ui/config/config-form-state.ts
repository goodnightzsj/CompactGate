import type {
  CompactGateConfig,
  ConfigProfileScope,
  PublicConfig,
  RouteUrlPresetKind,
  UpstreamConfig
} from "../../shared/types.js";
import { emptyClaudeModelMap, normalizeClaudeModelMap } from "./model-map.js";
import type { ConfigFormState } from "./types.js";
import type { OAuthAccountView } from "../../shared/oauth.js";
import { isApiKeyPriority, MAX_API_KEY_PRIORITY } from "../../shared/api-key-priority.js";
import { extractScopedProfileConfig, sameScopedProfileRuntime } from "../../shared/config-profile.js";
import { explicitRouteCredentialPatch, normalizeRouteUrl, publicRouteUrl, restoreRouteUrl, sameRouteUrlCredentials } from "../../shared/route-url.js";

const MEBIBYTE = 1024 * 1024;
const GIBIBYTE = 1024 * 1024 * 1024;

// These fields do not select or restate a connection's hidden credentials.
const IMPORT_INDEPENDENT_FIELDS: ReadonlyArray<keyof ConfigFormState> = [
  "primaryModelOverride", "primaryReasoningEffort", "primaryStateDomainId", "primaryStatePortability",
  "upstreamMode", "modelMode", "modelTemplate", "modelOverride", "claudeModelMap",
  "claudeCompactModelOverride", "claudeCompactUpstreamMode", "autoSchedulePrimaryFailover",
  "loggingPersistBody", "loggingKeepRecent", "loggingCaptureDir", "loggingCaptureBodyMaxMiB",
  "loggingCaptureDirMaxGiB", "loggingMaxDatabaseMiB"
];

export const IMPORT_CONNECTION_CONFLICT_MESSAGE = "配置已更新，但连接编辑仍基于旧凭据。输入已保留；请先采用已保存连接，再重新编辑连接。模型和日志编辑会保留。";

export function formAfterConfigConflict(draft: ConfigFormState, baseline: PublicConfig, config: PublicConfig): ConfigFormState {
  const original = formFromConfig(baseline);
  const saved = formFromConfig(config);
  const next = formAfterConfigImport(draft, original, config);
  const routes = [
    ["codexPrimary", baseline.primary, config.primary],
    ["codexCompact", baseline.compact, config.compact],
    ["claudePrimary", baseline.claude.primary, config.claude.primary],
    ["claudeCompact", baseline.claude.compact, config.claude.compact]
  ] as const;
  next.importConnectionConflict = draft.importConnectionConflict || routes.some(([prefix, before, after]) => {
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
    next[field] = draft[field];
    // Even an unchanged URL can now own a different secret, invisible to the
    // browser. Keep such edits readable but never silently rebase their keys.
    if (!IMPORT_INDEPENDENT_FIELDS.includes(field) && JSON.stringify(draft[field]) !== JSON.stringify(saved[field])) {
      next.importConnectionConflict = true;
    }
  }
  return next as ConfigFormState;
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
    "primaryModelOverride",
    "primaryReasoningEffort",
    "primaryStateDomainId",
    "codexCompactBaseUrl",
    "codexCompactOAuthAccountId",
    "codexCompactApiKey",
    "clearCodexCompactApiKey",
    "codexCompactCredentialPresetId",
    "codexCompactUpstreamProtocol",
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
    "claudeModelMap",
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
 * response would silently revert edits that save never carried. A save's captured
 * draft also protects newer edits in that slice. Keep the slice together so route
 * fields cannot be mixed with another draft's credentials. Applying a saved
 * profile deliberately replaces the slice and needs no captured draft.
 */
export function formAfterScopedProfileChange(
  draft: ConfigFormState,
  config: PublicConfig,
  scope: ConfigProfileScope,
  submittedDraft: ConfigFormState = draft
): ConfigFormState {
  const fields = SCOPED_PROFILE_FORM_FIELDS[scope];
  if (fields.some((field) => JSON.stringify(draft[field]) !== JSON.stringify(submittedDraft[field]))) {
    return draft;
  }
  const saved = formFromConfig(config);
  const next: Record<string, unknown> = { ...draft };
  for (const field of fields) {
    next[field] = saved[field];
  }
  return next as ConfigFormState;
}

export function emptyForm(): ConfigFormState {
  return {
    importConnectionConflict: false,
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
    codexCompactBaseUrl: "",
    codexCompactOAuthAccountId: "",
    codexCompactApiKey: "",
    clearCodexCompactApiKey: false,
    codexCompactCredentialPresetId: "",
    codexCompactUpstreamProtocol: "openai_responses",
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
    claudeModelMap: emptyClaudeModelMap(),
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
    loggingPersistBody: false,
    loggingKeepRecent: 200,
    loggingCaptureDir: "",
    loggingCaptureBodyMaxMiB: 1,
    loggingCaptureDirMaxGiB: 20,
    loggingMaxDatabaseMiB: 1024
  };
}

export function formFromConfig(config: PublicConfig): ConfigFormState {
  return {
    importConnectionConflict: false,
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
      tail: key.tail
    })),
    codexPrimaryKeyStrategy: config.primary.key_strategy ?? "fill_first",
    codexPrimaryRotationOptOut: config.primary.rotation_opt_out,
    codexPrimaryStickyReserveSeconds: config.primary.sticky_reserve_seconds ?? 0,
    primaryStatePortability: config.primary_failover.state_portability,
    codexCompactBaseUrl: config.compact.base_url,
    codexCompactOAuthAccountId: config.compact.oauth_account_id ?? "",
    codexCompactApiKey: "",
    clearCodexCompactApiKey: false,
    codexCompactCredentialPresetId: "",
    codexCompactUpstreamProtocol: config.compact.upstream_protocol,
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
      tail: key.tail
    })),
    claudePrimaryKeyStrategy: config.claude.primary.key_strategy ?? "fill_first",
    claudePrimaryRotationOptOut: config.claude.primary.rotation_opt_out,
    claudePrimaryStickyReserveSeconds: config.claude.primary.sticky_reserve_seconds ?? 0,
    claudeModelMap: normalizeClaudeModelMap(config.claude.model_map),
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
    loggingPersistBody: config.logging.persist_body,
    loggingKeepRecent: config.logging.keep_recent,
    loggingCaptureDir: config.logging.capture_dir ?? "",
    loggingCaptureBodyMaxMiB: config.logging.capture_body_max_bytes / MEBIBYTE,
    loggingCaptureDirMaxGiB: config.logging.capture_dir_max_bytes / GIBIBYTE,
    loggingMaxDatabaseMiB: config.logging.max_database_bytes / MEBIBYTE
  };
}

export function formToPatch(form: ConfigFormState) {
  assertImportResolved(form);
  return {
    ...codexProfilePatch(form),
    ...claudeProfilePatch(form),
    primary_failover: {
      auto_schedule: form.autoSchedulePrimaryFailover,
      state_portability: form.primaryStatePortability
    },
    logging: {
      persist_body: form.loggingPersistBody,
      keep_recent: boundedKeepRecent(form.loggingKeepRecent),
      capture_dir: normalizedCaptureDir(form.loggingCaptureDir),
      capture_body_max_bytes: bytesFromUnit(form.loggingCaptureBodyMaxMiB, MEBIBYTE),
      capture_dir_max_bytes: bytesFromUnit(form.loggingCaptureDirMaxGiB, GIBIBYTE),
      max_database_bytes: bytesFromUnit(form.loggingMaxDatabaseMiB, MEBIBYTE)
    }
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
    // A typed secret travels; an empty one means "keep the stored value", which
    // the server inherits by id. Deleting every row clears the pool outright.
    api_keys: form.codexPrimaryApiKeys.map((entry) => ({
      id: entry.id,
      label: entry.label,
      enabled: entry.enabled,
      priority: apiKeyPriority(entry.priority, `Codex 密钥 ${entry.label || entry.id}`),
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
    upstream_protocol: form.codexCompactUpstreamProtocol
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
      api_keys: form.claudePrimaryApiKeys.map((entry) => ({
        id: entry.id,
        label: entry.label,
        enabled: entry.enabled,
        priority: apiKeyPriority(entry.priority, `Claude 密钥 ${entry.label || entry.id}`),
        ...(entry.apiKey.trim().length > 0 ? { api_key: entry.apiKey.trim() } : {})
      }))
    },
    model_map: claudeModelMap,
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
  const current = draftComparisonState(formFromConfig(config));
  const draft = draftComparisonState(form);
  return JSON.stringify(current) !== JSON.stringify(draft);
}

export function changedConfigAreas(config: PublicConfig, form: ConfigFormState): string[] {
  const current = draftComparisonState(formFromConfig(config));
  const draft = draftComparisonState(form);
  const changed = (Object.keys(current) as Array<keyof ConfigFormState>)
    .filter((key) => JSON.stringify(current[key]) !== JSON.stringify(draft[key]));
  const areas: string[] = [];
  if (changed.some((key) => SCOPED_PROFILE_FORM_FIELDS.codex.includes(key))) areas.push("Codex");
  if (changed.some((key) => SCOPED_PROFILE_FORM_FIELDS.claude.includes(key))) areas.push("Claude");
  if (changed.some((key) => key === "primaryStatePortability" || key === "autoSchedulePrimaryFailover")) {
    areas.push("路由策略");
  }
  if (changed.some((key) => key.startsWith("logging"))) areas.push("日志存储");
  return areas;
}

export function applyDraftToConfigExport(
  config: CompactGateConfig,
  form: ConfigFormState,
  baseline?: PublicConfig
): CompactGateConfig {
  assertImportResolved(form);
  for (const [prefix, stored, kind] of [
    ["codexPrimary", config.primary, "codex_primary"],
    ["codexCompact", config.compact, "codex_compact"],
    ["claudePrimary", config.claude.primary, "claude_primary"],
    ["claudeCompact", config.claude.compact, "claude_compact"]
  ] as const) {
    const presetId = form[`${prefix}CredentialPresetId`];
    let preset = config.route_url_presets?.find(entry => entry.kind === kind && entry.id === presetId);
    if (presetId && !preset && baseline) {
      // The revision-pinned public and full snapshots preserve the same preset order.
      const index = baseline.route_url_presets.findIndex(entry => entry.kind === kind && entry.id === presetId);
      const candidate = config.route_url_presets?.[index];
      if (candidate?.kind === kind && publicRouteUrl(candidate.base_url) === baseline.route_url_presets[index].base_url) {
        preset = candidate;
      }
    }
    if (presetId && !preset) throw new Error("所选地址预设已不存在，请重新选择连接。");
    const baseUrl = restoreRouteUrl(form[`${prefix}BaseUrl`], preset?.base_url ?? stored.base_url);
    if (baseUrl === null || preset && normalizeRouteUrl(baseUrl) !== normalizeRouteUrl(preset.base_url)) {
      throw new Error("地址含有其他连接的隐藏凭据，请填写完整地址或重新选择已保存连接。");
    }
    form = { ...form, [`${prefix}BaseUrl`]: baseUrl, [`${prefix}CredentialPresetId`]: preset?.id ?? "" };
  }
  const claudeModelMap = normalizeClaudeModelMap(form.claudeModelMap);
  const next: CompactGateConfig = {
    listen: config.listen,
    primary: {
      ...config.primary,
      ...oauthCredentialDraft(form.codexPrimaryOAuthAccountId),
      base_url: form.codexPrimaryBaseUrl,
      upstream_protocol: form.codexPrimaryUpstreamProtocol,
      model_override: form.primaryModelOverride,
      reasoning_effort: form.primaryReasoningEffort,
      state_domain_id: form.primaryStateDomainId,
      key_strategy: form.codexPrimaryKeyStrategy,
      api_key_priority: apiKeyPriority(form.codexPrimaryApiKeyPriority, "Codex 直填密钥"),
      rotation_opt_out: form.codexPrimaryRotationOptOut,
      // The export needs a concrete number, so a blank or out-of-range box falls
      // back to what is stored rather than being omitted.
      sticky_reserve_seconds: boundedStickyReserve(form.codexPrimaryStickyReserveSeconds)
        ?? config.primary.sticky_reserve_seconds,
      api_keys: form.codexPrimaryApiKeys.filter(entry => entry.apiKey.trim() ||
        canInheritKeyPool(config.primary.base_url, form.codexPrimaryBaseUrl, form.codexPrimaryCredentialPresetId)).map((entry) => {
        // The export baseline is the full plaintext config, so an untouched
        // entry keeps its stored secret here — unlike the patch path, which has
        // to inherit by id on the server.
        const stored = config.primary.api_keys?.find((candidate) => candidate.id === entry.id);
        return {
          id: entry.id,
          label: entry.label,
          api_key: entry.apiKey.trim().length > 0 ? entry.apiKey.trim() : stored?.api_key ?? "",
          enabled: entry.enabled,
          priority: apiKeyPriority(entry.priority, `Codex 密钥 ${entry.label || entry.id}`)
        };
      })
    },
    compact: {
      ...config.compact,
      api_keys: canInheritKeyPool(config.compact.base_url, form.codexCompactBaseUrl, form.codexCompactCredentialPresetId) ? config.compact.api_keys : [],
      ...oauthCredentialDraft(form.codexCompactOAuthAccountId),
      base_url: form.codexCompactBaseUrl,
      upstream_protocol: form.codexCompactUpstreamProtocol,
      upstream_mode: form.upstreamMode,
      model_mode: form.modelMode,
      model_template: form.modelTemplate,
      model_override: form.modelOverride
    },
    claude: {
      primary: {
        ...config.claude.primary,
        ...oauthCredentialDraft(form.claudePrimaryOAuthAccountId),
        base_url: form.claudePrimaryBaseUrl,
        upstream_protocol: form.claudePrimaryUpstreamProtocol,
        model_override: claudeModelMap.default,
        key_strategy: form.claudePrimaryKeyStrategy,
        api_key_priority: apiKeyPriority(form.claudePrimaryApiKeyPriority, "Claude 直填密钥"),
        rotation_opt_out: form.claudePrimaryRotationOptOut,
        sticky_reserve_seconds: boundedStickyReserve(form.claudePrimaryStickyReserveSeconds)
          ?? config.claude.primary.sticky_reserve_seconds,
        api_keys: form.claudePrimaryApiKeys.filter(entry => entry.apiKey.trim() ||
          canInheritKeyPool(config.claude.primary.base_url, form.claudePrimaryBaseUrl, form.claudePrimaryCredentialPresetId)).map((entry) => {
          const stored = config.claude.primary.api_keys?.find((candidate) => candidate.id === entry.id);
          return {
            id: entry.id,
            label: entry.label,
            api_key: entry.apiKey.trim().length > 0 ? entry.apiKey.trim() : stored?.api_key ?? "",
            enabled: entry.enabled,
            priority: apiKeyPriority(entry.priority, `Claude 密钥 ${entry.label || entry.id}`)
          };
        })
      },
      compact: {
        ...config.claude.compact,
        api_keys: canInheritKeyPool(config.claude.compact.base_url, form.claudeCompactBaseUrl, form.claudeCompactCredentialPresetId) ? config.claude.compact.api_keys : [],
        ...oauthCredentialDraft(form.claudeCompactOAuthAccountId),
        base_url: form.claudeCompactBaseUrl,
        upstream_protocol: form.claudeCompactUpstreamProtocol,
        upstream_mode: form.claudeCompactUpstreamMode,
        model_override: form.claudeCompactModelOverride
      },
      model_map: claudeModelMap,
      scene_map: JSON.parse(JSON.stringify(config.claude.scene_map)),
      long_context_bytes: config.claude.long_context_bytes
    },
    timeouts: { ...config.timeouts },
    logging: {
      redact_body: config.logging.redact_body,
      persist_body: form.loggingPersistBody,
      // Falls back to the saved value where the patch path omits the key: an
      // export is a complete config, and writing the blank box through as 0 or
      // 1 byte produced a file CompactGate's own import then rejects.
      keep_recent: boundedKeepRecent(form.loggingKeepRecent) ?? config.logging.keep_recent,
      capture_dir: normalizedCaptureDir(form.loggingCaptureDir),
      capture_body_max_bytes: bytesFromUnit(form.loggingCaptureBodyMaxMiB, MEBIBYTE)
        ?? config.logging.capture_body_max_bytes,
      capture_dir_max_bytes: bytesFromUnit(form.loggingCaptureDirMaxGiB, GIBIBYTE)
        ?? config.logging.capture_dir_max_bytes,
      max_database_bytes: bytesFromUnit(form.loggingMaxDatabaseMiB, MEBIBYTE)
        ?? config.logging.max_database_bytes
    },
    primary_failover: {
      ...config.primary_failover,
      auto_schedule: form.autoSchedulePrimaryFailover,
      state_portability: form.primaryStatePortability
    },
    profiles: config.profiles,
    active_profile_id: config.active_profile_id,
    profile_scopes: { ...config.profile_scopes },
    route_url_presets: config.route_url_presets
  };

  applyApiKeyDraft(
    next.primary,
    form.codexPrimaryApiKey,
    form.clearCodexPrimaryApiKey,
    config.route_url_presets,
    form.codexPrimaryCredentialPresetId,
    "codex_primary"
  );
  applyApiKeyDraft(
    next.compact,
    form.codexCompactApiKey,
    form.clearCodexCompactApiKey,
    config.route_url_presets,
    form.codexCompactCredentialPresetId,
    "codex_compact"
  );
  applyApiKeyDraft(
    next.claude.primary,
    form.claudePrimaryApiKey,
    form.clearClaudePrimaryApiKey,
    config.route_url_presets,
    form.claudePrimaryCredentialPresetId,
    "claude_primary"
  );
  applyApiKeyDraft(
    next.claude.compact,
    form.claudeCompactApiKey,
    form.clearClaudeCompactApiKey,
    config.route_url_presets,
    form.claudeCompactCredentialPresetId,
    "claude_compact"
  );

  const patch = formToPatch(form);
  next.route_url_presets = next.route_url_presets?.map(preset => {
    const routes = preset.kind.startsWith("claude_") ? next.claude : next;
    const route = preset.kind.endsWith("_primary") ? routes.primary : routes.compact;
    const previousRoutes = preset.kind.startsWith("claude_") ? config.claude : config;
    const previous = preset.kind.endsWith("_primary") ? previousRoutes.primary : previousRoutes.compact;
    const wasManual = !previous.oauth_account_id && !(preset.kind.endsWith("_compact") &&
      previousRoutes.compact.upstream_mode === "primary" && previousRoutes.primary.oauth_account_id);
    if (route.oauth_account_id ||
      preset.kind.endsWith("_compact") && routes.compact.upstream_mode === "primary" && routes.primary.oauth_account_id ||
      normalizeRouteUrl(preset.base_url) !== normalizeRouteUrl(route.base_url)) return preset;
    if (wasManual && sameRouteUrlCredentials(previous, route)) {
      const patchRoutes = preset.kind.startsWith("claude_") ? patch.claude : patch;
      const routePatch = preset.kind.endsWith("_primary") ? patchRoutes.primary : patchRoutes.compact;
      return routePatch.credential_preset_id === preset.id
        ? { ...preset, ...explicitRouteCredentialPatch(route, routePatch) } : preset;
    }
    return { ...preset, api_key: route.api_key, api_key_env: route.api_key_env };
  });

  for (const scope of ["codex", "claude"] as const) {
    const state = next.profile_scopes?.[scope];
    if (!state?.active_profile_id || sameScopedProfileRuntime(config, next, scope)) continue;
    next.profile_scopes![scope] = { ...state, profiles: state.profiles?.map(profile =>
      profile.id === state.active_profile_id ? { ...profile, config: extractScopedProfileConfig(next, scope) } : profile) };
  }
  if (next.profiles && next.profile_scopes?.codex) next.profiles = next.profile_scopes.codex.profiles;

  return next;
}

export function renderLinkedModel(model: string, template: string): string {
  return template.replaceAll("{model}", model || "model");
}

function readUpstreamMode(value: unknown, fallback: "split" | "primary"): "split" | "primary" {
  return value === "split" || value === "primary" ? value : fallback;
}

function draftComparisonState(form: ConfigFormState) {
  return {
    importConnectionConflict: form.importConnectionConflict,
    codexPrimaryBaseUrl: form.codexPrimaryBaseUrl,
    codexPrimaryOAuthAccountId: form.codexPrimaryOAuthAccountId,
    codexPrimaryApiKey: normalizedApiKey(form.codexPrimaryApiKey),
    codexPrimaryApiKeyPriority: form.codexPrimaryApiKeyPriority === "" ? 0 : form.codexPrimaryApiKeyPriority,
    clearCodexPrimaryApiKey: form.clearCodexPrimaryApiKey,
    codexPrimaryCredentialPresetId: form.codexPrimaryCredentialPresetId,
    codexPrimaryUpstreamProtocol: form.codexPrimaryUpstreamProtocol,
    primaryModelOverride: form.primaryModelOverride,
    primaryReasoningEffort: form.primaryReasoningEffort,
    primaryStateDomainId: form.primaryStateDomainId,
    primaryStatePortability: form.primaryStatePortability,
    codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => [
      entry.id,
      entry.label,
      entry.apiKey,
      entry.enabled,
      entry.priority === "" ? 0 : entry.priority,
      entry.tail
    ]),
    codexPrimaryKeyStrategy: form.codexPrimaryKeyStrategy,
    codexPrimaryRotationOptOut: form.codexPrimaryRotationOptOut,
    codexPrimaryStickyReserveSeconds: form.codexPrimaryStickyReserveSeconds,
    codexCompactBaseUrl: form.codexCompactBaseUrl,
    codexCompactOAuthAccountId: form.codexCompactOAuthAccountId,
    codexCompactApiKey: normalizedApiKey(form.codexCompactApiKey),
    clearCodexCompactApiKey: form.clearCodexCompactApiKey,
    codexCompactCredentialPresetId: form.codexCompactCredentialPresetId,
    codexCompactUpstreamProtocol: form.codexCompactUpstreamProtocol,
    claudePrimaryBaseUrl: form.claudePrimaryBaseUrl,
    claudePrimaryOAuthAccountId: form.claudePrimaryOAuthAccountId,
    claudePrimaryApiKey: normalizedApiKey(form.claudePrimaryApiKey),
    claudePrimaryApiKeyPriority: form.claudePrimaryApiKeyPriority === "" ? 0 : form.claudePrimaryApiKeyPriority,
    clearClaudePrimaryApiKey: form.clearClaudePrimaryApiKey,
    claudePrimaryCredentialPresetId: form.claudePrimaryCredentialPresetId,
    claudePrimaryUpstreamProtocol: form.claudePrimaryUpstreamProtocol,
    claudePrimaryApiKeys: form.claudePrimaryApiKeys.map((entry) => [
      entry.id,
      entry.label,
      entry.apiKey,
      entry.enabled,
      entry.priority === "" ? 0 : entry.priority,
      entry.tail
    ]),
    claudePrimaryKeyStrategy: form.claudePrimaryKeyStrategy,
    claudePrimaryRotationOptOut: form.claudePrimaryRotationOptOut,
    claudePrimaryStickyReserveSeconds: form.claudePrimaryStickyReserveSeconds,
    claudeModelMap: normalizeClaudeModelMap(form.claudeModelMap),
    claudeCompactBaseUrl: form.claudeCompactBaseUrl,
    claudeCompactOAuthAccountId: form.claudeCompactOAuthAccountId,
    claudeCompactApiKey: normalizedApiKey(form.claudeCompactApiKey),
    clearClaudeCompactApiKey: form.clearClaudeCompactApiKey,
    claudeCompactCredentialPresetId: form.claudeCompactCredentialPresetId,
    claudeCompactUpstreamProtocol: form.claudeCompactUpstreamProtocol,
    claudeCompactModelOverride: form.claudeCompactModelOverride,
    claudeCompactUpstreamMode: form.claudeCompactUpstreamMode,
    upstreamMode: form.upstreamMode,
    modelMode: form.modelMode,
    modelTemplate: form.modelTemplate,
    modelOverride: form.modelOverride,
    autoSchedulePrimaryFailover: form.autoSchedulePrimaryFailover,
    loggingPersistBody: form.loggingPersistBody,
    loggingKeepRecent: form.loggingKeepRecent,
    loggingCaptureDir: normalizedCaptureDir(form.loggingCaptureDir),
    loggingCaptureBodyMaxMiB: form.loggingCaptureBodyMaxMiB,
    loggingCaptureDirMaxGiB: form.loggingCaptureDirMaxGiB,
    loggingMaxDatabaseMiB: form.loggingMaxDatabaseMiB
  };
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

function canInheritKeyPool(savedBaseUrl: string, draftBaseUrl: string, credentialPresetId: string): boolean {
  return !credentialPresetId || normalizeRouteUrl(savedBaseUrl) === normalizeRouteUrl(draftBaseUrl);
}

function applyApiKeyDraft(
  target: UpstreamConfig,
  value: string,
  shouldClear: boolean,
  presets: CompactGateConfig["route_url_presets"],
  credentialPresetId: string,
  kind: RouteUrlPresetKind
): void {
  if (target.oauth_account_id) return;
  const preset = (presets ?? []).find((candidate) =>
    candidate.id === credentialPresetId && candidate.kind === kind && normalizeRouteUrl(candidate.base_url) === normalizeRouteUrl(target.base_url)
  );
  if (preset) {
    target.api_key = preset.api_key;
    target.api_key_env = preset.api_key_env;
  }
  // Explicit key edits override only that field, just as in the config PATCH.
  Object.assign(target, apiKeyPatch(value, shouldClear));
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
function boundedStickyReserve(value: number): number | undefined {
  return Number.isFinite(value) && value >= 0
    ? Math.min(86_400, Math.round(value))
    : undefined;
}
