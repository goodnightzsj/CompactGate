import { readFile, readdir, rename, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ConfigStore, DEFAULT_CONFIG } from "../src/server/config.js";
import { readConfigBackup, writeFileAtomically } from "../src/server/config-file-repository.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { ClientIdentityStore, resolveClientIdentityStatePath } from "../src/server/client-identity-store.js";
import { RequestLogger, resolveLogDatabasePath } from "../src/server/logger.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";

it("writes, reopens and isolates all sidecars at their filename limits", async () => {
  const dir = await makeConfigDir();
  const issuer = oauthTestProvider("openrouter");
  const files = [230, 240, 241, 250, 255, 255].map((length, i) => path.join(dir, "x".repeat(length - 6) + i + ".json"));
  for (const file of files) {
    const store = await ConfigStore.load(file, issuer);
    let id: string;
    try {
      expect(store.oauth.list()).toHaveLength(0);
      await store.patch({ logging: { keep_recent: 1 } });
      id = await issuer.authorize(store.oauth);
    } finally { store.oauth.close(); }
    const reopened = await ConfigStore.load(file, issuer);
    try { expect(reopened.oauth.list().map(account => account.id)).toEqual([id]); } finally { reopened.oauth.close(); }

    const options = { statePath: resolveClientIdentityStatePath(file), fetchLatestVersion: async () => null };
    const identity = new ClientIdentityStore(options);
    await identity.load();
    expect(identity.status().enabled).toBe(true);
    await identity.update({ enabled: false });
    identity.close();
    const restored = new ClientIdentityStore(options);
    await restored.load();
    expect(restored.status().enabled).toBe(false);
    restored.close();

    const log = resolveLogDatabasePath(file);
    const logger = new RequestLogger(1, log);
    try {
      expect(logger.findProviderStateBinding(["fixture"])).toBeNull();
      expect(logger.rememberProviderStateBinding(["fixture"], { stateDomainId: file, profileId: "test", generation: 1 })).toBe(true);
      for (const suffix of ["-wal", "-shm"]) expect((await stat(log + suffix)).isFile()).toBe(true);
    } finally { await logger.close(); }
    const reloaded = new RequestLogger(1, resolveLogDatabasePath(file));
    try { expect(reloaded.findProviderStateBinding(["fixture"])?.stateDomainId).toBe(file); } finally { await reloaded.close(); }
  }
  expect((await readdir(dir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
});

it("reuses an existing WAL database when only its initial rollback-journal name would overflow", async () => {
  const dir = await makeConfigDir();
  const stem = "w".repeat(239);
  const legacyPath = path.join(dir, stem + "-logs.sqlite");
  const temporary = path.join(dir, "seed.sqlite");
  const seed = new DatabaseSync(temporary);
  seed.exec("PRAGMA journal_mode=WAL; CREATE TABLE marker(id INTEGER); INSERT INTO marker VALUES (9)");
  seed.close();
  await rename(temporary, legacyPath);
  const config = path.join(dir, stem + ".json");
  expect(resolveLogDatabasePath(config)).toBe(legacyPath);
  const logger = new RequestLogger(1, resolveLogDatabasePath(config));
  await logger.close();
  const check = new DatabaseSync(legacyPath, { readOnly: true });
  try { expect(check.prepare("SELECT id FROM marker").get()?.id).toBe(9); } finally { check.close(); }
});

it("keeps an existing multibyte legacy identity if the filesystem supports its name", async () => {
  const dir = await makeConfigDir();
  const stem = "配".repeat(83);
  const legacy = path.join(dir, stem + "-client-identity.json");
  try { await writeFile(legacy, JSON.stringify({ enabled: false })); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return; throw error; }
  expect(resolveClientIdentityStatePath(path.join(dir, stem + ".json"))).toBe(legacy);
  const store = new ClientIdentityStore({ statePath: legacy });
  await store.load();
  expect(store.status().enabled).toBe(false);
  await store.update({ enabled: true });
  store.close();
  expect(JSON.parse(await readFile(legacy, "utf8")).enabled).toBe(true);
});

it.each(["synthetic.json", ...[180, 192, 193, 200, 240].map(bytes => `${"c".repeat(bytes - 5)}.json`), `${"配".repeat(78)}.json`])(
  "saves, rotates and restores a legal configuration named %s", async name => {
    const directory = await makeConfigDir();
    const file = path.join(directory, name);
    const store = await ConfigStore.load(file);
    try {
      for (const value of [101, 102, 103, 104, 105]) {
        await store.patch({ logging: { keep_recent: value } });
        expect(JSON.parse(await readFile(file, "utf8")).logging.keep_recent).toBe(value);
        // Make retention order deterministic even on coarse timestamp filesystems.
        for (const backup of await store.listBackups()) {
          const saved = (await readConfigBackup(file, backup.id) as typeof DEFAULT_CONFIG).logging.keep_recent;
          const when = new Date(1_700_000_000_000 + saved * 1000);
          await utimes(path.join(directory, backup.id), when, when);
        }
      }
      const backups = await store.listBackups();
      expect(backups).toHaveLength(3);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      for (const backup of backups) {
        expect(Buffer.byteLength(backup.id)).toBeLessThanOrEqual(255);
        expect((await stat(path.join(directory, backup.id))).mode & 0o777).toBe(0o600);
      }
      expect(await readConfigBackup(file, backups[2].id)).toMatchObject({ logging: { keep_recent: 102 } });
      await store.restoreBackup(backups[2].id);
      expect(store.get().logging.keep_recent).toBe(102);
      expect(JSON.parse(await readFile(file, "utf8")).logging.keep_recent).toBe(102);
      const restored = await store.listBackups();
      expect(restored).toHaveLength(3);
      await store.deleteBackup(restored[0].id);
      expect(await store.listBackups()).toHaveLength(2);
      expect((await readdir(directory)).filter(entry => entry.endsWith(".tmp"))).toEqual([]);
    } finally { await store.oauth.close(); }
  }
);

it("keeps backup ownership distinct for long names sharing a prefix", async () => {
  const directory = await makeConfigDir();
  const files = ["a", "b"].map(suffix => path.join(directory, `${"c".repeat(194)}${suffix}.json`));
  const stores = await Promise.all(files.map(file => ConfigStore.load(file)));
  try {
    for (let index = 0; index < stores.length; index += 1) {
      await stores[index].patch({ logging: { keep_recent: index + 1 } });
      await stores[index].patch({ logging: { keep_recent: index + 11 } });
    }
    const [first] = await stores[0].listBackups();
    const [second] = await stores[1].listBackups();
    expect(first.id).not.toBe(second.id);
    await expect(stores[0].restoreBackup(second.id)).rejects.toThrow("Invalid config backup id.");
    await expect(stores[0].deleteBackup(second.id)).rejects.toThrow("Invalid config backup id.");
    for (const value of [20, 21, 22, 23]) await stores[0].patch({ logging: { keep_recent: value } });
    expect(await stores[1].listBackups()).toEqual([second]);
    expect(await readConfigBackup(files[1], second.id)).toMatchObject({ logging: { keep_recent: 2 } });
  } finally { await Promise.all(stores.map(store => store.oauth.close())); }
});

it("reads and restores existing unshortened backup IDs", async () => {
  const directory = await makeConfigDir();
  const name = `${"c".repeat(175)}.json`;
  const file = path.join(directory, name);
  const backupId = `${name}.backup.1700000000000.00000000-0000-4000-8000-000000000000.json`;
  await writeFile(path.join(directory, backupId), JSON.stringify({ ...DEFAULT_CONFIG,
    logging: { ...DEFAULT_CONFIG.logging, keep_recent: 77 } }), { mode: 0o600 });
  const store = await ConfigStore.load(file);
  try {
    expect((await store.listBackups()).map(backup => backup.id)).toEqual([backupId]);
    await store.restoreBackup(backupId);
    expect(store.get().logging.keep_recent).toBe(77);
    await store.deleteBackup(backupId);
    expect(await store.listBackups()).toEqual([]);
  } finally { await store.oauth.close(); }
});

it("atomically replaces a 255-byte target without extending its filename", async () => {
  const directory = await makeConfigDir();
  const file = path.join(directory, "x".repeat(255));
  await writeFileAtomically(file, "before");
  await writeFileAtomically(file, "after");
  expect(await readFile(file, "utf8")).toBe("after");
  expect(await readdir(directory)).toEqual([path.basename(file)]);
});
