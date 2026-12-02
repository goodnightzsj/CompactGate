import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

it.each(["duplicate", "overflow"])("restores a pre-upgrade raw %s backup using the load contract", async mode => {
  const dir = await makeConfigDir();
  const file = path.join(dir, "fixture.json");
  const backupId = "fixture.json.backup.1700000000000.00000000-0000-4000-8000-000000000000.json";
  const input = { logging: { keep_recent: 77 }, route_url_presets: Array.from({ length: mode === "duplicate" ? 2 : 25 }, (_, i) => ({
    id: "p" + i, kind: "codex_primary", base_url: "https://p" + (mode === "duplicate" ? 0 : i) + ".invalid", api_key: "synthetic-" + i
  })) };
  const raw = JSON.stringify(input, null, 3) + "\n";
  await writeFile(path.join(dir, backupId), raw);
  const legacyFile = path.join(dir, "legacy.json");
  await writeFile(legacyFile, raw);
  const legacy = await ConfigStore.load(legacyFile);
  const expected = legacy.get();
  legacy.oauth.close();
  const store = await ConfigStore.load(file);
  try {
    expect((await store.listBackups()).map(backup => backup.id)).toContain(backupId);
    expect(await store.restoreBackup(backupId)).toEqual(expected);
    expect(await readFile(path.join(dir, backupId), "utf8")).toBe(raw);
    await expect(store.importConfig(input)).rejects.toThrow(/URL preset/);
    expect(store.get()).toEqual(expected);
    const restarted = await ConfigStore.load(file);
    try { expect(restarted.get()).toEqual(expected); }
    finally { restarted.oauth.close(); }
  } finally { store.oauth.close(); }
});

it.each(["duplicate", "overflow"])("restores an automatic %s legacy backup after restart without losing its source", async mode => {
  const file = path.join(await makeConfigDir(), "fixture.json");
  const input = {route_url_presets: Array.from({length: mode === "duplicate" ? 2 : 25}, (_, i) => ({
    id: "p" + i, kind: "codex_primary", base_url: "https://p" + (mode === "duplicate" ? 0 : i) + ".invalid",
    api_key: "synthetic-" + i
  }))};
  const raw = JSON.stringify(input, null, 3) + "\n";
  await writeFile(file, raw);
  const store = await ConfigStore.load(file);
  const before = store.get();
  try { await store.patch({logging: {keep_recent: 89}}); }
  finally { store.oauth.close(); }
  const reopened = await ConfigStore.load(file);
  try {
    const [backup] = await reopened.listBackups();
    expect(await reopened.restoreBackup(backup.id)).toEqual(before);
    const archived = JSON.parse(await readFile(path.join(path.dirname(file), backup.id), "utf8"));
    expect(Buffer.from(archived._compactgate_legacy_source_base64, "base64").toString()).toBe(raw);
    await expect(reopened.importConfig(input)).rejects.toThrow(/URL preset/);
    expect(reopened.get()).toEqual(before);
  } finally { reopened.oauth.close(); }
});

it("does not pair an externally replaced legacy file with a stale effective snapshot", async () => {
  const file = path.join(await makeConfigDir(), "fixture.json");
  const route = {kind: "codex_primary", base_url:"https://example.invalid"};
  await writeFile(file, JSON.stringify({ route_url_presets: [route, route] }));
  const store = await ConfigStore.load(file);
  try {
    await writeFile(file, "{}");
    await expect(store.patch({ logging: { keep_recent: 70 } })).rejects.toMatchObject({status:409});
    expect(await readFile(file, "utf8")).toBe("{}");
    expect(await store.listBackups()).toEqual([]);
  } finally { store.oauth.close(); }
});
