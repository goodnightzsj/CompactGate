import type { IncomingMessage, ServerResponse } from "node:http";
import type { CompactGateConfig, ConfigProfileScope } from "../shared/types.js";
import { ConfigError } from "./config.js";
import { FileCommitError } from "./config-file-repository.js";
import {
  isRecord,
  readJsonBody,
  sendJson,
  summaryForError
} from "./http-utils.js";
import { broadcastRuntimeSnapshot, type ServerRuntime } from "./server-runtime.js";
import { handleOAuthApi } from "./api-oauth-routes.js";

export async function handleConfigApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  runtime: ServerRuntime
): Promise<boolean> {
  const { configStore, primaryFailover } = runtime;
  try {
    if (await handleOAuthApi(req, res, url, configStore, () => broadcastConfigSnapshot(runtime))) return true;
  } catch (error) {
    if (error instanceof FileCommitError) {
      broadcastConfigSnapshot(runtime, false, [error]);
    }
    throw error;
  }

  async function commit(
    write: () => Promise<CompactGateConfig>,
    syncLogging = false
  ): Promise<void> {
    const failures: unknown[] = [];
    try {
      await write();
    } catch (error) {
      if (!(error instanceof FileCommitError) || error.filePath !== configStore.getConfigPath()) throw error;
      failures.push(error);
    }
    // Post-rename failure must not leave runtime consumers on the old config.
    broadcastConfigSnapshot(runtime, syncLogging, failures);
  }

  function applyManualProfileSwitch(next: CompactGateConfig, previous: CompactGateConfig): void {
    const profileId = next.profile_scopes?.codex?.active_profile_id;
    if (profileId && profileId !== previous.profile_scopes?.codex?.active_profile_id) {
      primaryFailover.forceNextProfileSelection(next, profileId);
    }
  }

  if (req.method === "GET" && url.pathname === "/api/config") {
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/config/env-presence") {
    sendJson(res, 200, { presence: envPresence(url.searchParams.get("names") ?? "") });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/config/profiles") {
    const publicConfig = configStore.toPublicConfig();
    const requestedScope = url.searchParams.get("scope");
    if (requestedScope === "codex" || requestedScope === "claude") {
      sendJson(res, 200, publicConfig.profile_scopes[requestedScope]);
      return true;
    }

    sendJson(res, 200, {
      profiles: publicConfig.profiles,
      active_profile_id: publicConfig.active_profile_id,
      profile_scopes: publicConfig.profile_scopes
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/config/profiles/diff") {
    const scope = readProfileScope({}, url);
    const profileId = url.searchParams.get("profile_id") ?? "";
    if (!profileId) {
      throw new ConfigError("config profile diff requires a profile id.");
    }
    const baseProfileId = url.searchParams.get("base_profile_id");
    if (baseProfileId !== null && !baseProfileId) {
      throw new ConfigError("config profile diff base profile id must not be empty.");
    }
    sendJson(res, 200, await configStore.diffProfile(scope, profileId, baseProfileId ?? undefined));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/config/export") {
    sendJson(res, 200, configStore.get(url.searchParams.get("revision")));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/export") {
    const draft = await readJsonBody(req, { required: true });
    sendJson(res, 200, configStore.previewPatch(draft, url.searchParams.get("revision")));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/diff") {
    const draft = await readJsonBody(req, { required: true });
    sendJson(res, 200, configStore.previewDraftDiff(draft, url.searchParams.get("revision")));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/config/backups") {
    sendJson(res, 200, { backups: await configStore.listBackups() });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/backups") {
    sendJson(res, 200, { backup: await configStore.createBackup() });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/config/backups/diff") {
    const backupId = url.searchParams.get("backup_id") ?? "";
    sendJson(res, 200, await configStore.diffBackup(backupId));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/config/backups/download") {
    const backupId = url.searchParams.get("backup_id") ?? "";
    const payload = await configStore.downloadBackup(backupId);
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-disposition", `attachment; filename="${backupId.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
    sendJson(res, 200, payload);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/backups/restore") {
    const body = requireBackupConfirmation(await readJsonBody(req), "restore");
    await commit(() => configStore.restoreBackup(body.backup_id, applyManualProfileSwitch), true);
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "DELETE" && url.pathname === "/api/config/backups") {
    const body = requireBackupConfirmation(await readJsonBody(req), "delete");
    await configStore.deleteBackup(body.backup_id);
    sendJson(res, 200, { deleted: true });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/import") {
    const importedConfig = await readJsonBody(req, { required: true });
    await commit(() => configStore.importConfig(importedConfig, applyManualProfileSwitch), true);
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/import/preview") {
    const importedConfig = await readJsonBody(req, { required: true });
    sendJson(res, 200, await configStore.previewImport(importedConfig));
    return true;
  }

  if (req.method === "PATCH" && url.pathname === "/api/config") {
    const patch = await readJsonBody(req);
    await commit(() => configStore.patch(patch, applyManualProfileSwitch), true);
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/profiles") {
    const body = await readJsonBody(req);
    const record = requireRecordBody(body, "config profile save requires a name string.");
    if (typeof record.name !== "string") {
      throw new ConfigError("config profile save requires a name string.");
    }
    const name = record.name;

    const profilePatch = Object.hasOwn(record, "config") ? record.config : {};
    await commit(() => configStore.saveProfile(
      readProfileScope(record, url),
      name,
      profilePatch,
      record.revision
    ));
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "PATCH" && url.pathname === "/api/config/profiles") {
    const body = requireRecordBody(
      await readJsonBody(req),
      "config profile update requires a profile id."
    );
    const profilePatch = Object.hasOwn(body, "config") ? body.config : undefined;
    await commit(() => configStore.updateProfile(
      readProfileScope(body, url),
      readProfileId(body, "update"),
      typeof body.name === "string" ? body.name : undefined,
      profilePatch,
      body.revision
    ));
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/profiles/reorder") {
    const body = requireRecordBody(
      await readJsonBody(req),
      "config profile reorder requires a profile id list."
    );
    const profileIds = Array.isArray(body.profile_ids) ? body.profile_ids : body.ordered_profile_ids;
    if (!Array.isArray(profileIds) || profileIds.some((profileId) => typeof profileId !== "string")) {
      throw new ConfigError("config profile reorder requires a profile id list.");
    }

    await commit(() => configStore.reorderProfiles(readProfileScope(body, url), profileIds, body.revision));
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/profiles/duplicate") {
    const body = requireRecordBody(
      await readJsonBody(req),
      "config profile duplicate requires a profile id."
    );
    await commit(() => configStore.duplicateProfile(
      readProfileScope(body, url),
      readProfileId(body, "duplicate"),
      typeof body.name === "string" ? body.name : undefined,
      readOptionalProfileScope(body.target_scope),
      body.revision
    ));
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "DELETE" && url.pathname === "/api/config/profiles") {
    const body = requireRecordBody(
      await readJsonBody(req),
      "config profile delete requires a profile id."
    );
    await commit(() => configStore.deleteProfile(readProfileScope(body, url), readProfileId(body, "delete"), body.revision));
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/config/profiles/apply") {
    const body = requireRecordBody(
      await readJsonBody(req),
      "config profile apply requires a profile id."
    );
    const scope = readProfileScope(body, url);
    const profileId = readProfileId(body, "apply");
    await commit(() => configStore.applyProfile(scope, profileId, undefined, (applied) => {
      if (scope === "codex") primaryFailover.forceNextProfileSelection(applied, profileId);
    }), true);
    sendJson(res, 200, configStore.toPublicConfig());
    return true;
  }

  return false;
}

function broadcastConfigSnapshot(
  runtime: ServerRuntime,
  syncLogging = false,
  failures: unknown[] = []
): void {
  const { configStore, logger, captureWriter } = runtime;
  const synchronize = (action: () => void): void => {
    try { action(); } catch (error) { failures.push(error); }
  };
  if (syncLogging) {
    const config = configStore.get();
    const logging = config.logging;
    synchronize(() => logger.providerStateRecovery.configureRetention(config.primary_failover.state_recovery_retention_hours ?? 0));
    synchronize(() => logger.configure({
      keepRecent: logging.keep_recent,
      maxDatabaseBytes: logging.max_database_bytes
    }));
    synchronize(() => captureWriter.configure(
      logging.capture_dir,
      logging.capture_body_max_bytes,
      logging.capture_dir_max_bytes
    ));
  }
  synchronize(() => runtime.primaryFailover.invalidateAdmission());
  synchronize(() => runtime.claudeKeyPool.invalidateAdmission());
  synchronize(() => broadcastRuntimeSnapshot(runtime));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures,
    `Changes were committed, but synchronization failed: ${failures.map(summaryForError).join("; ")}`, { cause: failures[0] });
}

function requireRecordBody(body: unknown, message: string): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new ConfigError(message);
  }

  return body;
}

function readProfileId(body: Record<string, unknown>, operation: string): string {
  const profileId = typeof body.profile_id === "string" ? body.profile_id : body.id;
  if (typeof profileId !== "string") {
    throw new ConfigError(`config profile ${operation} requires a profile id.`);
  }

  return profileId;
}

function readProfileScope(body: Record<string, unknown>, url: URL): ConfigProfileScope {
  const value = typeof body.scope === "string" ? body.scope : url.searchParams.get("scope") ?? "codex";
  if (value !== "codex" && value !== "claude") {
    throw new ConfigError("config profile scope must be codex or claude.");
  }
  return value;
}

function readOptionalProfileScope(value: unknown): ConfigProfileScope | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (value !== "codex" && value !== "claude") {
    throw new ConfigError("config profile target_scope must be codex or claude.");
  }
  return value;
}

function requireBackupConfirmation(
  body: unknown,
  operation: "restore" | "delete"
): { backup_id: string } {
  if (
    !isRecord(body) ||
    typeof body.backup_id !== "string" ||
    body.backup_id.length === 0 ||
    body.confirm !== true
  ) {
    throw new ConfigError(`config backup ${operation} requires backup_id and confirm=true.`);
  }

  return { backup_id: body.backup_id };
}

const MAX_ENV_PRESENCE_NAMES = 16;

/** Presence booleans for named process env vars; values never leave the server. */
function envPresence(raw: string): Record<string, boolean> {
  const names = [...new Set(raw.split(",").map((name) => name.trim()).filter(Boolean))];
  if (names.length > MAX_ENV_PRESENCE_NAMES) {
    throw new ConfigError(`env-presence accepts at most ${MAX_ENV_PRESENCE_NAMES} names.`);
  }
  const presence: Record<string, boolean> = {};
  for (const name of names) {
    if (name.length > 128 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new ConfigError("env-presence names must be valid environment variable names.");
    }
    presence[name] = Boolean(process.env[name]?.trim());
  }
  return presence;
}
