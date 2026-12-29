import { lstatSync, promises as fs, realpathSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { CompactGateConfig, ConfigBackupMetadata } from "../shared/types.js";
import { ConfigError } from "./config-internals.js";

export type { ConfigBackupMetadata } from "../shared/types.js";

const CONFIG_FILE_MODE = 0o600;
const MAX_CONFIG_BACKUPS = 3;
export const MAX_FILENAME_BYTES = 255;

function configFileSpelling(configPath: string): string {
  const resolved = path.resolve(configPath);
  try {
    const actual = path.basename(realpathSync.native(resolved));
    // Preserve explicit symlink ownership: atomic config writes replace the link, not its target.
    if (actual !== path.basename(resolved) && !lstatSync(resolved).isSymbolicLink()) {
      return path.join(path.dirname(resolved), actual);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return resolved;
}

export function resolveConfigSidecarPath(configPath: string, suffix: "oauth.json" | "client-identity.json" | "logs.sqlite"): string {
  const { dir, name, base, ext } = path.parse(configFileSpelling(configPath));
  const filename = `${name}-${suffix}`;
  const previous = path.join(dir, filename);
  const qualified = () => path.join(dir, `.compactgate-${createHash("sha256").update(base).digest("hex")}.${suffix}`);
  if (ext !== ".json") {
    const destination = qualified();
    // The legacy stem does not identify which extension owned this data. Never adopt or move it.
    if (!sidecarStat(destination) && sidecarStat(previous)) {
      process.emitWarning(`Ambiguous legacy state at ${previous}; using ${destination} for ${base}. The old state was not moved. Confirm ownership before migrating it offline.`);
    }
    return destination;
  }
  // A fresh SQLite database creates -journal before switching to the shorter -wal/-shm names.
  const sqlite = suffix === "logs.sqlite";
  if (Buffer.byteLength(filename) + (sqlite ? "-journal".length : 0) <= MAX_FILENAME_BYTES) return previous;
  const old = sidecarStat(previous);
  // Some filesystems accept longer UTF-8 names; an existing WAL database may also still fit.
  if (old && (!sqlite || !old.isFile() || old.size > 0)) return previous;
  return qualified();
}

function sidecarStat(file: string) {
  try {
    return statSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENAMETOOLONG") throw error;
  }
  return null;
}

export class FileCommitError extends ConfigError {
  constructor(readonly filePath: string, cause: unknown,
    message = "File replacement was committed, but its durability could not be confirmed. Saved changes are active; check storage before retrying.") {
    super(message, 500);
    this.name = "FileCommitError";
    this.cause = cause;
  }
}

export interface LoadedConfigFile {
  resolvedPath: string;
  value: unknown;
  missing: boolean;
  raw?: Buffer;
}

interface LegacyConfigBackup {
  source: Buffer;
  effective: CompactGateConfig;
}

export async function readConfigFile(configPath: string): Promise<LoadedConfigFile> {
  const resolvedPath = configFileSpelling(configPath);
  try {
    const raw = await fs.readFile(resolvedPath);
    return {
      resolvedPath,
      value: JSON.parse(raw.toString("utf8")) as unknown,
      raw,
      missing: false
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw error;
    }

    return {
      resolvedPath,
      value: null,
      missing: true
    };
  }
}

export async function writeConfigFile(
  configPath: string,
  config: CompactGateConfig,
  legacy?: LegacyConfigBackup
): Promise<string> {
  const resolvedPath = path.resolve(configPath);
  const directory = path.dirname(resolvedPath);
  await fs.mkdir(directory, { recursive: true });
  let backupId: string | null;
  try {
    backupId = await backupCurrentConfig(resolvedPath, legacy);
  } catch (error) {
    if (error instanceof FileCommitError) {
      throw new Error("Config was not changed: durability of its backup could not be confirmed.", { cause: error });
    }
    throw error;
  }
  try {
    await writeFileAtomically(resolvedPath, `${JSON.stringify(config, null, 2)}\n`);
  } catch (error) {
    if (!(error instanceof FileCommitError) && backupId) {
      try { await deleteConfigBackup(resolvedPath, backupId); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], "Config was not changed, but cleanup of its redundant backup failed."); }
    }
    throw error;
  }
  try {
    await pruneConfigBackups(resolvedPath, MAX_CONFIG_BACKUPS);
  } catch (error) {
    throw new FileCommitError(resolvedPath, error,
      "Config replacement was committed, but backup cleanup failed. Saved changes are active; check storage before retrying.");
  }
  return new Date().toISOString();
}

export async function listConfigBackups(configPath: string): Promise<ConfigBackupMetadata[]> {
  const resolvedPath = path.resolve(configPath);
  const directory = path.dirname(resolvedPath);
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const backups = await Promise.all(entries
    .filter((entry) => entry.isFile() && isConfigBackupId(resolvedPath, entry.name))
    .map(async (entry) => {
      try {
        const stats = await fs.stat(path.join(directory, entry.name));
        return {
          id: entry.name,
          created_at: stats.mtime.toISOString(),
          size_bytes: stats.size,
          mtimeMs: stats.mtimeMs
        };
      } catch (error) {
        // A concurrent prune can delete an old backup between the readdir and
        // this stat. That is the ring working as intended, not a listing
        // failure, so drop the row instead of failing the whole request.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw error;
      }
    }));

  return backups
    .filter((backup): backup is NonNullable<typeof backup> => backup !== null)
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.id.localeCompare(left.id))
    .map(({ mtimeMs: _mtimeMs, ...metadata }) => metadata);
}

export async function createConfigBackup(configPath: string): Promise<ConfigBackupMetadata> {
  const resolvedPath = path.resolve(configPath);
  const backupId = await backupCurrentConfig(resolvedPath);
  if (!backupId) throw new ConfigError("Config file was not found.", 404);
  await pruneConfigBackups(resolvedPath, MAX_CONFIG_BACKUPS);
  const stats = await fs.stat(path.join(path.dirname(resolvedPath), backupId));
  return { id: backupId, created_at: stats.mtime.toISOString(), size_bytes: stats.size };
}

export async function readConfigBackup(configPath: string, backupId: string): Promise<unknown> {
  const backupPath = resolveConfigBackupPath(configPath, backupId);
  try {
    return JSON.parse(await fs.readFile(backupPath, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError("Config backup was not found.");
    }
    throw error;
  }
}

export async function deleteConfigBackup(configPath: string, backupId: string): Promise<void> {
  const resolvedPath = path.resolve(configPath);
  try {
    await fs.rm(resolveConfigBackupPath(resolvedPath, backupId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError("Config backup was not found.");
    }
    throw error;
  }
  await syncDirectory(path.dirname(resolvedPath));
}

async function backupCurrentConfig(configPath: string, legacy?: LegacyConfigBackup): Promise<string | null> {
  let raw: Buffer;
  try {
    raw = await fs.readFile(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (legacy) throw new ConfigError("Legacy config changed on disk. Reload before saving.", 409);
      return null;
    }
    throw error;
  }

  const timestamp = Date.now().toString().padStart(13, "0");
  const backupId = `${configBackupPrefix(configPath)}${timestamp}.${randomUUID()}.json`;
  if (legacy && !legacy.source.equals(raw)) throw new ConfigError("Legacy config changed on disk. Reload before saving.", 409);
  // Keep one atomic, directly restorable snapshot and the byte-exact legacy source for manual recovery.
  const contents = legacy ? JSON.stringify({ ...legacy.effective, _compactgate_legacy_source_base64: raw.toString("base64") }) : raw;
  await writeFileAtomically(path.join(path.dirname(configPath), backupId), contents);
  return backupId;
}

async function pruneConfigBackups(configPath: string, keep: number): Promise<void> {
  const backups = await listConfigBackups(configPath);
  for (const backup of backups.slice(keep)) {
    await deleteConfigBackup(configPath, backup.id);
  }
}

export async function writeFileAtomically(filePath: string, contents: string | Buffer): Promise<void> {
  const directory = path.dirname(filePath);
  const suffix = `.${process.pid}.${randomUUID()}.tmp`;
  const temporaryName = `.${path.basename(filePath)}${suffix}`;
  const temporaryPath = path.join(directory, Buffer.byteLength(temporaryName) <= MAX_FILENAME_BYTES
    ? temporaryName : `.compactgate${suffix}`);
  const handle = await fs.open(temporaryPath, "wx", CONFIG_FILE_MODE);
  try {
    await handle.writeFile(contents);
    await handle.chmod(CONFIG_FILE_MODE);
    await handle.sync();
    await handle.close();
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
  try {
    await syncDirectory(directory);
  } catch (error) {
    throw new FileCommitError(filePath, error);
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function resolveConfigBackupPath(configPath: string, backupId: string): string {
  const resolvedPath = path.resolve(configPath);
  if (!isConfigBackupId(resolvedPath, backupId)) {
    throw new ConfigError("Invalid config backup id.");
  }
  return path.join(path.dirname(resolvedPath), backupId);
}

function configBackupPrefix(configPath: string): string {
  const name = path.basename(configPath);
  // Reserve 63 bytes for .backup., the timestamp, UUID and .json suffix.
  return Buffer.byteLength(name) + 63 <= MAX_FILENAME_BYTES ? `${name}.backup.`
    : `.compactgate-backup-${createHash("sha256").update(name).digest("hex")}.`;
}

function isConfigBackupId(configPath: string, backupId: string): boolean {
  if (path.basename(backupId) !== backupId) {
    return false;
  }
  return [configBackupPrefix(configPath), `${path.basename(configPath)}.backup.`].some(prefix => backupId.startsWith(prefix) &&
    /^\d{13}\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i
      .test(backupId.slice(prefix.length)));
}
