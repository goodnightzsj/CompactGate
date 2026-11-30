import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";

it("draft POST previews the exact new preset and eviction without writing; stale revisions do not export", async () => {
  const app = await startApp();
  const records = Array.from({length:24}, (_, i) => ({id:"p"+i, kind:"codex_primary",
    base_url:`https://p${i}.invalid/v1`, updated_at:new Date(1700000000000 + i * 1000).toISOString()}));
  await app.config.importConfig({route_url_presets:records});
  const before = app.config.get(), disk = await readFile(app.config.getConfigPath()), backups = await app.config.listBackups();
  const revision = app.config.revision;
  const patch = formToPatch({...formFromConfig(app.config.toPublicConfig()),
    codexPrimaryBaseUrl:"https://new.invalid/v1", codexPrimaryApiKey:"synthetic-new"});
  const url = app.url + "/api/config/export?revision=" + encodeURIComponent(revision);
  const preview = await fetchJson(url, "POST", patch);
  expect(preview.response.status).toBe(200);
  const rows = (preview.body as typeof before).route_url_presets!;
  const fresh = rows.find(item => item.base_url === "https://new.invalid/v1")!;
  expect(fresh).toMatchObject({api_key:"synthetic-new"});
  expect(rows.filter(row => row.kind === "codex_primary")).toHaveLength(24);
  expect(rows.some(row => row.id === "p0")).toBe(false);
  expect(app.config.get()).toEqual(before);
  expect(app.config.revision).toBe(revision);
  expect(await app.config.listBackups()).toEqual(backups);
  expect(await readFile(app.config.getConfigPath())).toEqual(disk);
  expect((await fetch(url).then(response => response.json())).route_url_presets).toEqual(before.route_url_presets);
  const actual = await app.config.patch(JSON.parse(JSON.stringify(patch)));
  expect(actual.route_url_presets!.map(p => [p.id,p.base_url,p.api_key])).toEqual(rows.map(p => [p.id,p.base_url,p.api_key]));
  expect((await fetchJson(url,"POST",patch)).response.status).toBe(409);
  await app.config.importConfig(preview.body);
  await app.config.patch({primary:{base_url:"https://other.invalid/v1",api_key:"synthetic-other"}});
  await app.config.patch({primary:{base_url:fresh.base_url,credential_preset_id:fresh.id}});
  expect(app.config.get().primary.api_key).toBe("synthetic-new");
});
