import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { Plugin } from "vite";

export function studioPublish(): Plugin {
  let output: string, stage: string;
  return {
    name: "studio-publish",
    apply: (config, env) => env.command === "build" && config.build?.write !== false,
    enforce: "post",
    config(config) {
      output = path.resolve(config.root ?? ".", config.build?.outDir ?? "dist/public");
      stage = path.join(path.dirname(output), `.studio-build-${randomUUID()}`);
      return { build: { outDir: stage } };
    },
    // CLI, build() and watch share this last Rollup hook. A failed write is
    // followed by closeBundle too, so a close alone doesn't authorize publication.
    options: { order: "post", handler(options) {
      let emitted: Set<string> | undefined;
      return { ...options, plugins: [options.plugins, {
        name: "studio-publish-finalize",
        writeBundle: { order: "post", sequential: true, handler(_options, bundle) {
          emitted = new Set(Object.keys(bundle).map(file => path.normalize(file)));
        } },
        closeBundle: { order: "post", sequential: true, handler(error) {
          try { if (!error && emitted) publish(stage, output, emitted, warning => this.warn(warning)); }
          finally { rmSync(stage, { recursive: true, force: true }); }
        } }
      }] };
    } }
  };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile())
    .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name))).sort();
}

// A replaced directory at the same path is not the one we created. Never follow a ledger path through a link.
function directoryId(output: string, name: string) {
  const parts = name.split(path.sep);
  if (parts.some(part => !part || part === "." || part === "..") || path.isAbsolute(name)) return null;
  let dir = output;
  for (const part of parts) {
    dir = path.join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isDirectory()) return null;
    if (dir === path.join(output, name)) return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  }
  return null;
}

function entryId(entry: string) {
  return createHash("sha256").update(readFileSync(entry)).digest("hex");
}

// Keep the disk's spelling on case-insensitive volumes, including existing parent directories.
function existingPathName(output: string, name: string): string {
  const parts = name.split(path.sep);
  if (path.isAbsolute(name) || parts.some(part => !part || part === "." || part === "..")) return name;
  let dir = output;
  for (const [i, part] of parts.entries()) {
    const target = path.join(dir, part), stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() && !stat.isFile()) return path.join(path.relative(output, dir), ...parts.slice(i));
    dir = path.join(output, path.relative(realpathSync.native(output), realpathSync.native(target)));
    if (!stat.isDirectory()) return path.join(path.relative(output, dir), ...parts.slice(i + 1));
  }
  return path.relative(output, dir);
}

// Check all paths before changing any live name. A directory can only give way
// if every entry belongs to the publisher and no retained immutable asset is lost.
function publicationConflicts(output: string, sources: Map<string, string>, owned: Set<string>, adoptIdentical: boolean,
  retained: Set<string>, immutable: Set<string>, knownImmutable: Set<string>, directories: Map<string, string>): Set<string> {
  const blockers = new Set<string>();
  function checkOwned(name: string) {
    const target = path.join(output, name), stat = lstatSync(target);
    if (stat.isDirectory() && directories.has(name)) {
      for (const entry of readdirSync(target)) checkOwned(path.join(name, entry));
      return;
    } else if (stat.isFile() && owned.has(name) && !retained.has(name)) return;
    throw new Error(`Unowned or retained Studio path blocks publication: ${name}`);
  }
  for (const [file, src] of sources) {
    let name = "";
    for (const part of file.split(path.sep)) {
      name = path.join(name, part);
      if (blockers.has(name)) break;
      const dst = path.join(output, name), stat = lstatSync(dst, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isDirectory() && name !== file) continue;
      if (stat.isFile() && name === file) {
        if (!owned.has(file)) {
          // A matching older build may lack an inventory for its public files.
          if (!adoptIdentical || !readFileSync(dst).equals(readFileSync(src))) {
            throw new Error(`Unowned Studio path blocks publication: ${file}`);
          }
        } else if ((immutable.has(file) || knownImmutable.has(file)) && !readFileSync(dst).equals(readFileSync(src))) {
          throw new Error(`Conflicting immutable Studio asset: ${file}`);
        }
      } else {
        checkOwned(name);
        blockers.add(name);
      }
      break;
    }
  }
  return blockers;
}

function publish(stage: string, output: string, emitted: Set<string>, warn: (message: string) => void) {
  const files = filesUnder(stage);
  const nextEntry = path.join(stage, "index.html"), liveEntry = path.join(output, "index.html");
  const id = entryId(nextEntry);
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(output + ".releases.sqlite");
  const undo: Array<() => void> = [];
  let backup: string | undefined, backupIndex = 0;
  const backupPath = () => path.join(backup ??= mkdtempSync(stage + "-rollback-"), String(backupIndex++));
  const directories = new Map<string, string>();
  function ensureDir(dir: string) {
    if (existsSync(dir)) return;
    ensureDir(path.dirname(dir));
    mkdirSync(dir);
    undo.push(() => rmdirSync(dir));
    const name = path.relative(output, dir);
    directories.set(name, directoryId(output, name)!);
  }
  function replaceFile(src: string, dst: string) {
    const old = existsSync(dst) ? backupPath() : null;
    if (old) copyFileSync(dst, old); // Keep the live name available until the atomic rename.
    renameSync(src, dst);
    undo.push(() => old ? renameSync(old, dst) : unlinkSync(dst));
  }
  try {
    // In rollback journal mode, take the commit lock before touching files; WAL readers need not leave.
    db.exec("PRAGMA busy_timeout=10000; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS release (slot INTEGER PRIMARY KEY, entry TEXT, assets TEXT, previous TEXT)");
    const legacy = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='immutable_asset'").get();
    db.exec("CREATE TABLE IF NOT EXISTS immutable_asset (name TEXT PRIMARY KEY)");
    const last = db.prepare("SELECT entry, assets, previous FROM release WHERE slot=1").get();
    const liveId = existsSync(liveEntry) ? entryId(liveEntry) : null;
    const recorded = last && liveId === last.entry;
    db.exec("CREATE TABLE IF NOT EXISTS owned_directory (name TEXT PRIMARY KEY, identity TEXT NOT NULL)");
    if (recorded) for (const row of db.prepare("SELECT name, identity FROM owned_directory").all()) {
      const name = String(row.name);
      if (directoryId(output, name) === row.identity) directories.set(existingPathName(output, name), String(row.identity));
    }
    // A missing or mismatched inventory cannot prove ownership of existing files.
    const current = recorded ? (JSON.parse(String(last.assets)) as string[]).map(file => existingPathName(output, file)) : [];
    const prior = recorded ? (JSON.parse(String(last.previous)) as string[]).map(file => existingPathName(output, file)) : [];
    const knownImmutable = new Set(db.prepare("SELECT name FROM immutable_asset").all().map(row => existingPathName(output, String(row.name))));
    const sources = new Map<string, string>(), immutable = new Set<string>();
    for (const file of files) if (file !== "index.html") {
      const name = existingPathName(output, file);
      sources.set(name, path.join(stage, file));
      // Vite copies publicDir verbatim; only Rollup's generated assets are content-addressed.
      if (file.startsWith("assets" + path.sep) && emitted.has(file)) immutable.add(name);
    }
    const assets = [...sources.keys()].sort();
    // Only a different app build ages old tabs. The v1 ledger tracked every path under assets/.
    const sameBuild = recorded && liveId === id && (legacy ? [...immutable].every(file => current.includes(file))
      : JSON.stringify(current.filter(file => knownImmutable.has(file)).sort()) === JSON.stringify([...immutable].sort()));
    // The legacy inventory cannot distinguish removed bundles from removed public files.
    const previous = sameBuild ? legacy ? [...new Set([...prior, ...current])] : prior : current;
    const keep = new Set([...assets, ...previous]);
    mkdirSync(output, { recursive: true });
    const owned = new Set(recorded ? [...prior, ...current] : []);
    const retained = new Set(previous.filter(file => legacy ? file.startsWith("assets" + path.sep) : knownImmutable.has(file)));
    const adoptIdentical = liveId !== null && (legacy || !recorded);
    for (const file of publicationConflicts(output, sources, owned, adoptIdentical, retained, immutable, knownImmutable, directories)) {
      const dst = path.join(output, file), old = backupPath();
      renameSync(dst, old);
      undo.push(() => renameSync(old, dst));
      for (const name of directories.keys()) if (name === file || name.startsWith(file + path.sep)) directories.delete(name);
    }
    for (const [file, src] of sources) {
      const dst = path.join(output, file);
      if (immutable.has(file) && existsSync(dst)) continue;
      ensureDir(path.dirname(dst));
      replaceFile(src, dst);
    }
    db.prepare("INSERT OR REPLACE INTO release VALUES (1,?,?,?)").run(id, JSON.stringify(assets), JSON.stringify(previous));
    db.exec("DELETE FROM immutable_asset");
    const add = db.prepare("INSERT OR IGNORE INTO immutable_asset VALUES (?)");
    const fixed = new Set(assets.filter(file => !immutable.has(file)));
    for (const file of new Set([...knownImmutable, ...immutable])) if (keep.has(file) && !fixed.has(file)) add.run(file);
    replaceFile(nextEntry, liveEntry);
    // Only retire files recorded by this publisher, never arbitrary output files.
    const expired = new Set([...prior, ...current].filter(file => !keep.has(file)));
    let cleanupWarning: string | undefined;
    try {
      if (expired.size) for (const file of filesUnder(output)) {
        if (file !== "index.html" && expired.has(file)) {
          const dst = path.join(output, file), old = backupPath();
          copyFileSync(dst, old);
          unlinkSync(dst);
          undo.push(() => renameSync(old, dst));
          expired.delete(file);
        }
      }
      for (const name of [...directories.keys()].sort((a, b) => b.length - a.length)) {
        const dst = path.join(output, name);
        if (readdirSync(dst).length) continue;
        const old = backupPath();
        renameSync(dst, old);
        undo.push(() => renameSync(old, dst));
        directories.delete(name);
      }
    } catch (error) {
      // The entry already switched. Keep the unretired names eligible for the next distinct build.
      db.prepare("UPDATE release SET previous=? WHERE slot=1").run(JSON.stringify([...previous, ...expired]));
      cleanupWarning = `Studio published, but could not retire all expired assets: ${String(error)}`;
    }
    db.exec("DELETE FROM owned_directory");
    const addDirectory = db.prepare("INSERT INTO owned_directory VALUES (?, ?)");
    for (const [name, identity] of directories) addDirectory.run(name, identity);
    db.exec("COMMIT");
    undo.length = 0;
    if (cleanupWarning) warn(cleanupWarning);
  } catch (error) {
    const failures: unknown[] = [];
    for (const restore of undo.reverse()) try { restore(); } catch (failure) { failures.push(failure); }
    if (failures.length) {
      const retainedBackup = backup;
      backup = undefined;
      throw new AggregateError([error, ...failures], retainedBackup
        ? `Studio rollback failed; backups retained at ${retainedBackup}` : "Studio rollback failed while removing new files");
    }
    throw error;
  } finally {
    db.close();
    if (backup) try { rmSync(backup, { recursive: true, force: true }); }
    catch (error) { warn(`Could not remove Studio rollback directory ${backup}: ${String(error)}`); }
  }
}
