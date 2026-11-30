import { promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { CompactGateConfig } from "../shared/types.js";
import { ConfigError } from "./config-internals.js";

const CONFIG_FILE_MODE = 0o600;
const MAX_CONFIG_BACKUPS = 3;
const MAX_FILENAME_BYTES = 255;

export class FileCommitError extends ConfigError {
  constructor(readonly filePath: string, cause: unknown,
    message = "File replacement was committed, but its durability could not be confirmed. Saved changes are active; check storage before retrying.") {
    super(message, 500);
    this.name = "FileCommitError";
    this.cause = cause;
  }
}

export interface ConfigBackupMetadata {
  id: string;
  created_at: string;
  size_bytes: number;
}

export interface LoadedConfigFile {
  resolvedPath: string;
  value: unknown;
  missing: boolean;
}

export async function readConfigFile(configPath: string): Promise<LoadedConfigFile> {
  const resolvedPath = path.resolve(configPath);
  try {
    const raw = await fs.readFile(resolvedPath, "utf8");
    return {
      resolvedPath,
      value: JSON.parse(raw) as unknown,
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
  config: CompactGateConfig
): Promise<string> {
  const resolvedPath = path.resolve(configPath);
  const directory = path.dirname(resolvedPath);
  await fs.mkdir(directory, { recursive: true });
  let backupId: string | null;
  try {
    backupId = await backupCurrentConfig(resolvedPath);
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

async function backupCurrentConfig(configPath: string): Promise<string | null> {
  let raw: Buffer;
  try {
    raw = await fs.readFile(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }

  const timestamp = Date.now().toString().padStart(13, "0");
  const backupId = `${configBackupPrefix(configPath)}${timestamp}.${randomUUID()}.json`;
  await writeFileAtomically(path.join(path.dirname(configPath), backupId), raw);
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
