import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";

const invalidIds = ["", "   "];
const errorMessage = "route_url_presets.id must not be empty.";
const preset = (id: string, kind = "codex_primary") => ({
  id, kind, base_url: "https://target.synthetic.invalid/v1", api_key: "synthetic-target", api_key_env: ""
});

it.each((["import", "patch"] as const).flatMap(operation =>
  ["codex_primary", "codex_compact", "claude_primary", "claude_compact"].flatMap(kind =>
    invalidIds.map(id => ({ operation, kind, id })))))(
  "$operation rejects empty $kind ID '$id' without publishing or writing", async ({ operation, kind, id }) => {
    const file = path.join(await makeConfigDir(), "synthetic.json");
    const store = await ConfigStore.load(file);
    try {
      await store.patch({ primary: { api_key: "synthetic-current" } });
      const before = store.get();
      const revision = store.revision;
      const disk = await readFile(file, "utf8");
      const patch = { route_url_presets: [preset(id, kind)] };
      await expect(operation === "import" ? store.importConfig(patch) : store.patch(patch)).rejects.toThrow(errorMessage);
      expect(store.get()).toEqual(before);
      expect(store.revision).toBe(revision);
      expect(await readFile(file, "utf8")).toBe(disk);
      expect(await store.listBackups()).toEqual([]);
    } finally { store.oauth.close(); }
  }
);

it.each(invalidIds)("rejects an empty ID '%s' on load without rewriting the source", async id => {
  const file = path.join(await makeConfigDir(), "synthetic.json");
  const source = JSON.stringify({ route_url_presets: [preset(id)] });
  await writeFile(file, source);
  await expect(ConfigStore.load(file).then(store => { store.oauth.close(); return store; })).rejects.toThrow(errorMessage);
  expect(await readFile(file, "utf8")).toBe(source);
});

it.each(invalidIds)("rejects an empty ID '%s' on restore and retains the backup and current config", async id => {
  const file = path.join(await makeConfigDir(), "synthetic.json");
  const store = await ConfigStore.load(file);
  try {
    await store.patch({ logging: { keep_recent: 10 } });
    await store.patch({ logging: { keep_recent: 20 } });
    const backup = (await store.listBackups())[0];
    const backupFile = path.join(path.dirname(file), backup.id);
    const invalid = JSON.stringify({ route_url_presets: [preset(id)] });
    await writeFile(backupFile, invalid);
    const before = store.get();
    const revision = store.revision;
    const disk = await readFile(file, "utf8");
    await expect(store.restoreBackup(backup.id)).rejects.toThrow(errorMessage);
    expect(store.get()).toEqual(before);
    expect(store.revision).toBe(revision);
    expect(await readFile(file, "utf8")).toBe(disk);
    expect(await readFile(backupFile, "utf8")).toBe(invalid);
  } finally { store.oauth.close(); }
});

it.each(["import", "patch"] as const)("HTTP %s rejects the invalid preset and preserves the active credential", async operation => {
  const app = await startApp();
  const before = app.config.get();
  const result = await fetchJson(app.url + (operation === "import" ? "/api/config/import" : "/api/config"),
    operation === "import" ? "POST" : "PATCH", { route_url_presets: [preset("")] });
  expect(result.response.status).toBe(400);
  expect(JSON.stringify(result.body)).toContain(errorMessage);
  expect(app.config.get()).toEqual(before);
});

it.each([undefined, "custom-preset"])("retains generated and custom IDs (%s) and their credential binding", async id => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  try {
    await store.importConfig({ route_url_presets: [{ ...preset("unused"), id }] });
    const saved = store.toPublicConfig().route_url_presets[0];
    expect(saved.id.length).toBeGreaterThan(0);
    if (id) expect(saved.id).toBe(id);
    await store.patch({ primary: { credential_preset_id: saved.id } });
    expect(store.get().primary).toMatchObject({ base_url: saved.base_url, api_key: "synthetic-target" });
  } finally { store.oauth.close(); }
});
