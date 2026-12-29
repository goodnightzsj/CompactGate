import type {
  CompactGateConfig,
  ConfigBackupDiff,
  ConfigDraftDiff,
  ConfigImportPreview,
  ConfigProfileDiff,
  ConfigProfileScope,
  PublicConfig,
  RouteUrlPreset
} from "../shared/types.js";
import { cloneConfig, ConfigError, isRecord } from "./config-internals.js";
import { DEFAULT_CONFIG } from "./config-defaults.js";
import { validateImportedConfigContainers } from "./config-import-validation.js";
import { OAuthStore, type OAuthStoreOptions } from "./oauth-store.js";
import {
  createConfigBackup,
  deleteConfigBackup,
  FileCommitError,
  listConfigBackups,
  readConfigBackup,
  readConfigFile,
  writeConfigFile,
  type ConfigBackupMetadata
} from "./config-file-repository.js";
import {
  applyProfile as applyConfigProfile,
  deleteProfile as deleteConfigProfile,
  duplicateProfile as duplicateConfigProfile,
  reorderProfiles as reorderConfigProfiles,
  saveProfile as saveConfigProfile,
  updateProfile as updateConfigProfile
} from "./config-profile-mutations.js";
import {
  getProfileScopeState,
  mergeProfileScopes,
  profileConfigToRuntime,
  syncActiveProfilesFromRuntime,
  validateProfileConfig
} from "./config-profile-scope.js";
import { buildPublicConfig } from "./config-public.js";
import { diffPublicConfigs } from "./config-backup-diff.js";
import {
  applyRouteUrlCredentialPresetBindings,
  isRouteUrlPresetKind,
  mergeRouteUrlPresets,
  publicRouteUrlPresetId,
  routeUrlEntriesFromRuntime,
  type ConfigMergeMode,
  withRecordedRouteUrlPresets
} from "./config-route-presets.js";
import {
  mergeRuntimeConfig,
  validateBaseUrl,
  validateRuntimeConfig
} from "./config-runtime.js";

export { ConfigError } from "./config-internals.js";
export { DEFAULT_CONFIG } from "./config-defaults.js";
export { parseListenAddress } from "./config-runtime.js";

type ConfigCommitEffect = (next: CompactGateConfig, previous: CompactGateConfig) => void;

export class ConfigRevisionError extends ConfigError {
  constructor() {
    // Keep the ConfigError name, status and message used by existing clients.
    super("Config patch was built from a superseded revision. Reload the config and reapply the change.", 409);
  }
}

export class ConfigStore {
  private current: CompactGateConfig;
  private legacyPresetSource?: Buffer;

  private lastSavedAt: string | null = null;

  /**
   * Bumped on every successful mutation so a client can pin the snapshot its
   * patch was built from. The boot half is seeded from the wall clock rather
   * than a constant: after a restart the counter must not walk back through
   * values a still-open Studio tab is holding, or a stale patch would look
   * current again.
   */
  private readonly revisionBoot = Date.now().toString(36);

  private revisionCounter = 0;

  private mutationQueue: Promise<void> = Promise.resolve();

  private constructor(
    private readonly configPath: string,
    initial: CompactGateConfig,
    readonly oauth: OAuthStore
  ) {
    this.current = initial;
  }

  static async load(configPath: string, oauthOptions: OAuthStoreOptions = {}): Promise<ConfigStore> {
    const loaded = await readConfigFile(configPath);
    const config = loaded.missing ? DEFAULT_CONFIG : mergeConfig(DEFAULT_CONFIG, loaded.value, "load");

    validateConfig(config);
    const store = new ConfigStore(loaded.resolvedPath, config, await OAuthStore.load(loaded.resolvedPath, oauthOptions));
    store.validateOAuthBindings(config);
    if (isRecord(loaded.value) && Array.isArray(loaded.value.route_url_presets)
      && loaded.value.route_url_presets.length > (config.route_url_presets?.length ?? 0)) store.legacyPresetSource = loaded.raw;
    return store;
  }

  get(revision?: unknown): CompactGateConfig {
    // Check and clone synchronously so a draft export cannot mix revisions.
    this.assertRevisionCurrent(revision);
    return cloneConfig(this.current);
  }

  get revision(): string {
    return `r${this.revisionBoot}-${this.revisionCounter}`;
  }

  getConfigPath(): string {
    return this.configPath;
  }

  async patch(patch: unknown, onCommit?: ConfigCommitEffect): Promise<CompactGateConfig> {
    if (!isRecord(patch)) {
      throw new ConfigError("Config patch must be a JSON object.");
    }

    return this.mutate(() => buildPatchedConfig(this.current, patch), patch.revision, onCommit);
  }

  previewPatch(patch: unknown, revision: unknown): CompactGateConfig {
    if (typeof revision !== "string") throw new ConfigError("Draft export requires the saved config revision.");
    this.assertRevisionCurrent(revision);
    if (!isRecord(patch)) throw new ConfigError("Config patch must be a JSON object.");
    const candidate = buildPatchedConfig(this.current, patch);
    validateConfig(candidate);
    this.validateOAuthBindings(candidate);
    return candidate;
  }

  previewDraftDiff(patch: unknown, revision: unknown): ConfigDraftDiff {
    if (typeof revision !== "string") throw new ConfigError("Draft diff requires the saved config revision.");
    this.assertRevisionCurrent(revision);
    if (!isRecord(patch)) throw new ConfigError("Config patch must be a JSON object.");
    const candidate = buildPatchedConfig(this.current, patch);
    validateConfig(candidate);
    this.validateOAuthBindings(candidate);
    const currentPublic = buildPublicConfig({
      config: this.current,
      configPath: this.configPath,
      lastSavedAt: this.lastSavedAt,
      revision: this.revision,
      oauth: this.oauth
    });
    const draftPublic = buildPublicConfig({
      config: candidate,
      configPath: this.configPath,
      lastSavedAt: this.lastSavedAt,
      revision: this.revision,
      oauth: this.oauth
    });
    const { changes, truncated } = diffPublicConfigs(currentPublic, draftPublic);
    return { changes, truncated };
  }

  async importConfig(value: unknown, onCommit?: ConfigCommitEffect): Promise<CompactGateConfig> {
    if (!isRecord(value)) {
      throw new ConfigError("Imported config must be a JSON object.");
    }

    return this.mutate(() => mergeConfig(DEFAULT_CONFIG, value, "replace"), undefined, onCommit);
  }

  async previewImport(value: unknown): Promise<ConfigImportPreview> {
    if (!isRecord(value)) {
      throw new ConfigError("Imported config must be a JSON object.");
    }

    return this.queue(async () => {
      // Same effective config and validation as importConfig, without writing.
      const imported = mergeConfig(DEFAULT_CONFIG, value, "replace");
      validateConfig(imported);
      this.validateOAuthBindings(imported);
      const currentPublic = buildPublicConfig({
        config: this.current,
        configPath: this.configPath,
        lastSavedAt: this.lastSavedAt,
        revision: this.revision,
        oauth: this.oauth
      });
      const importedPublic = buildPublicConfig({
        config: imported,
        configPath: this.configPath,
        lastSavedAt: null,
        revision: "",
        oauth: this.oauth
      });
      const { changes, truncated } = diffPublicConfigs(currentPublic, importedPublic);
      return { changes, truncated };
    });
  }

  async saveProfile(
    scope: ConfigProfileScope,
    name: string,
    patch: unknown,
    revision?: unknown
  ): Promise<CompactGateConfig> {
    return this.mutate(() => saveConfigProfile(this.current, scope, name, patch), revision);
  }

  async updateProfile(
    scope: ConfigProfileScope,
    profileId: string,
    name: string | undefined,
    patch: unknown,
    revision?: unknown
  ): Promise<CompactGateConfig> {
    return this.mutate(() => updateConfigProfile(this.current, scope, profileId, name, patch), revision);
  }

  async duplicateProfile(
    scope: ConfigProfileScope,
    profileId: string,
    name?: string,
    targetScope?: ConfigProfileScope,
    revision?: unknown
  ): Promise<CompactGateConfig> {
    return this.mutate(() =>
      duplicateConfigProfile(this.current, scope, profileId, name, targetScope ?? scope), revision);
  }

  async saveOAuthProfile(
    scope: ConfigProfileScope, accountId: string, name: string, model: string, revision: unknown
  ): Promise<CompactGateConfig> {
    return this.mutate(() => {
      const account = this.oauth.get(accountId);
      if (!account || (account.status !== "connected" && !(account.status === "expired" && account.can_refresh))) {
        throw new ConfigError("OAuth connection is not ready. Authorize it before creating a profile.", 409);
      }
      if (!model.trim() || model.length > 256 || /[\u0000-\u001f\u007f]/.test(model)) {
        throw new ConfigError("OAuth profile requires a model ID of at most 256 printable characters.");
      }
      if (getProfileScopeState(this.current, scope).profiles.some((profile) => profile.name === name.trim())) {
        throw new ConfigError("Profile name already exists. Choose a new name; OAuth creation never overwrites profiles.", 409);
      }
      const route = {
        base_url: account.base_url, upstream_protocol: account.upstream_protocol,
        api_key: "", api_key_env: "", api_keys: [], oauth_account_id: accountId,
        extra_headers: {}, proxy_url: "", model_override: model.trim(), rotation_opt_out: true
      };
      const patch = scope === "codex" ? {
        primary: { ...DEFAULT_CONFIG.primary, ...route },
        compact: { ...DEFAULT_CONFIG.compact, ...route, oauth_account_id: null, upstream_mode: "primary", model_mode: "custom" }
      } : {
        claude: {
          ...DEFAULT_CONFIG.claude,
          primary: { ...DEFAULT_CONFIG.claude.primary, ...route },
          compact: { ...DEFAULT_CONFIG.claude.compact, ...route, oauth_account_id: null, upstream_mode: "primary" },
          model_map: { ...DEFAULT_CONFIG.claude.model_map, default: model.trim() }
        }
      };
      return saveConfigProfile(this.current, scope, name, patch);
    }, revision);
  }

  async deleteProfile(scope: ConfigProfileScope, profileId: string, revision?: unknown): Promise<CompactGateConfig> {
    return this.mutate(() => deleteConfigProfile(this.current, scope, profileId), revision);
  }

  async diffProfile(scope: ConfigProfileScope, profileId: string, baseProfileId?: string): Promise<ConfigProfileDiff> {
    return this.queue(async () => {
      const state = getProfileScopeState(this.current, scope);
      const profile = state.profiles.find((item) => item.id === profileId);
      const baseProfile = baseProfileId
        ? state.profiles.find((item) => item.id === baseProfileId)
        : null;
      const candidate = applyConfigProfile(this.current, scope, profileId);
      validateConfig(candidate);
      this.validateOAuthBindings(candidate);
      const baseConfig = baseProfileId
        ? applyConfigProfile(this.current, scope, baseProfileId)
        : this.current;
      if (baseProfileId) {
        validateConfig(baseConfig);
        this.validateOAuthBindings(baseConfig);
      }
      const basePublic = buildPublicConfig({
        config: baseConfig,
        configPath: this.configPath,
        lastSavedAt: this.lastSavedAt,
        revision: this.revision,
        oauth: this.oauth
      });
      const candidatePublic = buildPublicConfig({
        config: candidate,
        configPath: this.configPath,
        lastSavedAt: this.lastSavedAt,
        revision: this.revision,
        oauth: this.oauth
      });
      const { changes, truncated } = diffPublicConfigs(basePublic, candidatePublic);
      return {
        scope,
        profile_id: profileId,
        profile_name: profile?.name ?? profileId,
        base_profile_id: baseProfileId ?? null,
        base_profile_name: baseProfileId ? baseProfile?.name ?? baseProfileId : null,
        changes,
        truncated
      };
    });
  }

  async reorderProfiles(scope: ConfigProfileScope, orderedProfileIds: string[], revision?: unknown): Promise<CompactGateConfig> {
    return this.mutate(() => reorderConfigProfiles(this.current, scope, orderedProfileIds), revision);
  }

  async applyProfile(scope: ConfigProfileScope, profileId: string, revision?: string, onCommit?: ConfigCommitEffect): Promise<CompactGateConfig> {
    return this.mutate(() => applyConfigProfile(this.current, scope, profileId), revision, onCommit);
  }

  async listBackups(): Promise<ConfigBackupMetadata[]> {
    await this.mutationQueue;
    return listConfigBackups(this.configPath);
  }

  async createBackup(): Promise<ConfigBackupMetadata> {
    return this.queue(() => createConfigBackup(this.configPath));
  }

  async restoreBackup(backupId: string, onCommit?: ConfigCommitEffect): Promise<CompactGateConfig> {
    return this.queue(async () => {
      let value: unknown;
      try {
        value = await readConfigBackup(this.configPath, backupId);
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new ConfigError("Config backup must contain valid JSON.");
        }
        throw error;
      }

      // Managed backups may predate strict imports; restore the same effective config as startup.
      const next = mergeConfig(DEFAULT_CONFIG, value, "load");
      validateConfig(next);
      this.validateOAuthBindings(next);
      return this.persist(next, onCommit);
    });
  }

  async deleteBackup(backupId: string): Promise<void> {
    return this.queue(() => deleteConfigBackup(this.configPath, backupId));
  }

  async diffBackup(backupId: string): Promise<ConfigBackupDiff> {
    return this.queue(async () => {
      let value: unknown;
      try {
        value = await readConfigBackup(this.configPath, backupId);
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new ConfigError("Config backup must contain valid JSON.");
        }
        throw error;
      }
      // Same effective config as restore would apply; schema validation is
      // enough for a read-only preview (OAuth bindings are checked on restore).
      const backup = mergeConfig(DEFAULT_CONFIG, value, "load");
      validateConfig(backup);
      const currentPublic = buildPublicConfig({
        config: this.current,
        configPath: this.configPath,
        lastSavedAt: this.lastSavedAt,
        revision: this.revision,
        oauth: this.oauth
      });
      const backupPublic = buildPublicConfig({
        config: backup,
        configPath: this.configPath,
        lastSavedAt: null,
        revision: "",
        oauth: this.oauth
      });
      const { changes, truncated } = diffPublicConfigs(currentPublic, backupPublic);
      return { backup_id: backupId, changes, truncated };
    });
  }

  async downloadBackup(backupId: string): Promise<unknown> {
    return this.queue(async () => {
      try {
        return await readConfigBackup(this.configPath, backupId);
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new ConfigError("Config backup must contain valid JSON.");
        }
        throw error;
      }
    });
  }

  toPublicConfig(): PublicConfig {
    return buildPublicConfig({
      config: this.get(),
      configPath: this.configPath,
      lastSavedAt: this.lastSavedAt,
      revision: this.revision,
      oauth: this.oauth
    });
  }

  private assertRevisionCurrent(revision: unknown): void {
    if (revision === undefined || revision === null) {
      return;
    }

    if (typeof revision !== "string") {
      throw new ConfigError("Config patch revision must be a string.");
    }

    if (revision !== this.revision) {
      // 409, not 400: nothing about the payload is malformed, the client simply
      // lost a race and has an override path ("save my draft anyway"). The
      // message text is load-bearing for older clients that detect the conflict
      // by matching it, so it must not change.
      throw new ConfigRevisionError();
    }
  }

  private async mutate(
    buildNext: () => CompactGateConfig,
    revision?: unknown,
    onCommit?: ConfigCommitEffect
  ): Promise<CompactGateConfig> {
    return this.queue(async () => {
      // Inside the mutation queue: checking before queueing would let two
      // concurrent writes both pass against the same revision.
      this.assertRevisionCurrent(revision);
      const next = buildNext();
      validateConfig(next);
      this.validateOAuthBindings(next);
      return this.persist(next, onCommit);
    });
  }

  private queue<T>(operation: () => Promise<T>): Promise<T> {
    const mutation = this.mutationQueue.catch(() => undefined).then(operation);
    this.mutationQueue = mutation.then(() => undefined, () => undefined);
    return mutation;
  }

  private validateOAuthBindings(config: CompactGateConfig): void {
    const runtimes = [config, ...["codex", "claude"].flatMap((scope) =>
      getProfileScopeState(config, scope as ConfigProfileScope).profiles.map((profile) => profileConfigToRuntime(profile.config))
    )];
    for (const runtime of runtimes) {
      for (const upstream of [runtime.primary, runtime.compact, runtime.claude.primary, runtime.claude.compact]) {
        this.oauth.assertBinding(upstream);
      }
    }
  }

  private async persist(next: CompactGateConfig, onCommit?: ConfigCommitEffect): Promise<CompactGateConfig> {
    let savedAt: string;
    let commitError: FileCommitError | undefined;
    try {
      savedAt = await writeConfigFile(this.configPath, next, this.legacyPresetSource
        ? { source: this.legacyPresetSource, effective: this.current } : undefined);
    } catch (error) {
      if (!(error instanceof FileCommitError) || error.filePath !== this.configPath) throw error;
      commitError = error;
      savedAt = new Date().toISOString();
    }
    const previous = this.current;
    this.legacyPresetSource = undefined;
    this.current = next;
    this.lastSavedAt = savedAt;
    this.revisionCounter += 1;
    // Compare within the write queue, including committed-but-not-durable writes.
    onCommit?.(next, previous);
    if (commitError) throw commitError;
    return this.get();
  }
}

export function buildPatchedConfig(current: CompactGateConfig, patch: Record<string, unknown>): CompactGateConfig {
  const merged = mergeConfig(current, applyRouteUrlCredentialPresetBindings(current, patch));
  const next = syncActiveProfilesFromRuntime(merged, current);
  return withRecordedRouteUrlPresets(next, routeUrlEntriesFromRuntime(next), routeUrlEntriesFromRuntime(current), patch);
}

export function validateConfig(config: CompactGateConfig): void {
  validateRuntimeConfig(config);

  const presetIds = new Set<string>();
  const publicPresetIds = new Set<string>();
  for (const preset of config.route_url_presets ?? []) {
    validateRouteUrlPreset(preset);
    const key = `${preset.kind}:${preset.id}`;
    if (presetIds.has(key)) throw new ConfigError(`${preset.kind} URL preset ids must be unique.`);
    presetIds.add(key);
    const publicKey = `${preset.kind}:${publicRouteUrlPresetId(preset)}`;
    if (publicPresetIds.has(publicKey)) throw new ConfigError(`${preset.kind} public URL preset ids must be unique.`);
    publicPresetIds.add(publicKey);
  }

  for (const scope of ["codex", "claude"] as const) {
    const state = getProfileScopeState(config, scope);
    const seenProfileIds = new Set<string>();
    for (const profile of state.profiles) {
      if (profile.id.trim().length === 0) {
        throw new ConfigError("profile.id is required.");
      }

      if (profile.name.trim().length === 0) {
        throw new ConfigError("profile.name is required.");
      }

      // Duplicates used to be accepted, after which `reorderProfiles` could
      // never succeed again: it demands one entry per profile and rejects
      // repeated ids, so no payload satisfied both. update/delete also hit both
      // rows at once. Reject them at the only gate every mutation passes.
      if (seenProfileIds.has(profile.id)) {
        throw new ConfigError(`${scope} profile ids must be unique.`);
      }
      seenProfileIds.add(profile.id);

      validateProfileConfig(profile.config, scope);
    }

    if (state.active_profile_id && !state.profiles.some((profile) => profile.id === state.active_profile_id)) {
      throw new ConfigError(`${scope}.active_profile_id must reference an existing profile.`);
    }
  }

  validateClaudeSceneProfileReferences(config);
}

function validateClaudeSceneProfileReferences(config: CompactGateConfig): void {
  const state = getProfileScopeState(config, "claude");
  const profileIds = new Set(state.profiles.map((profile) => profile.id));
  validateSceneReferences(config.claude.scene_map, profileIds, "claude.scene_map");
  for (const profile of state.profiles) {
    validateSceneReferences(
      profileConfigToRuntime(profile.config).claude.scene_map,
      profileIds,
      `profile_scopes.claude.${profile.id}.scene_map`
    );
  }
}

function validateSceneReferences(
  sceneMap: CompactGateConfig["claude"]["scene_map"],
  profileIds: Set<string>,
  field: string
): void {
  for (const [scene, target] of Object.entries(sceneMap)) {
    if (target.profile_id && !profileIds.has(target.profile_id)) {
      throw new ConfigError(`${field}.${scene}.profile_id must reference an existing Claude profile.`);
    }
  }
}

function validateRouteUrlPreset(preset: RouteUrlPreset): void {
  if (!isRouteUrlPresetKind(preset.kind)) {
    throw new ConfigError("route_url_presets.kind must be a known route URL preset kind.");
  }
  validateBaseUrl(preset.base_url, `route_url_presets.${preset.kind}.base_url`);

  if (!Number.isInteger(preset.usage_count) || preset.usage_count < 1) {
    throw new ConfigError("route_url_presets.usage_count must be a positive integer.");
  }

  if (
    preset.api_key_env.trim().length > 0 &&
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(preset.api_key_env)
  ) {
    throw new ConfigError("route_url_presets.api_key_env must be an environment variable name.");
  }
}

function mergeConfig(base: CompactGateConfig, patch: unknown, mode: ConfigMergeMode = "patch"): CompactGateConfig {
  if (!isRecord(patch)) throw new ConfigError("Config must be a JSON object.");
  const patchRecord = patch;
  const strict = mode !== "patch";
  if (strict) validateImportedConfigContainers(patchRecord);
  const runtime = mergeRuntimeConfig(base, patchRecord);
  const profileScopes = mergeProfileScopes(base, patchRecord, strict);

  return {
    ...runtime,
    active_profile_id: profileScopes.codex?.active_profile_id ?? null,
    profile_scopes: profileScopes,
    route_url_presets: mergeRouteUrlPresets(base.route_url_presets, patchRecord.route_url_presets, mode)
  };
}
