import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

function row(id: string, updated_at: string) {
  return { id, kind: "codex_primary", base_url: `https://${id}.invalid`, api_key_env: "ENV_" + id, updated_at };
}

it.each([
  ["2020-01-01T12:00:00+14:00", "2020-01-01T03:00:00-08:00"],
  ["2020-01-01T12:00:00Z", "2020-01-01T12:00:00.850Z"],
  ["unknown-old-date", "2020-01-01T12:00:00.850Z"]
])("evicts the older preset regardless of timestamp spelling (%s / %s)", async (older, newer) => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "fixture.json"));
  try {
    const others = Array.from({ length: 22 }, (_, i) => row("recent" + i, "2024-06-29T00:00:00Z"));
    const rows = [row("older", older), row("newer", newer), ...others];
    const imported = await store.importConfig({ route_url_presets: rows });
    expect(imported.route_url_presets?.find(item => item.id === "older")?.updated_at).toBe(older);
    const saved = await store.patch({ primary: { base_url: "https://next.invalid" } });
    const presets = saved.route_url_presets!.filter(p => p.kind === "codex_primary");
    expect(presets).toHaveLength(24);
    expect(presets.find(p => p.id === "newer")).toMatchObject({ api_key_env: "ENV_newer", updated_at: newer });
    expect(presets.some(p => p.id === "older")).toBe(false);
  } finally { store.oauth.close(); }
});

it("keeps file order for equivalent instants and the last entry when migrating a legacy duplicate", async () => {
  const utc = row("utc", "2020-01-01T10:00:00.000Z");
  const offset = row("offset", "2020-01-01T12:00:00+02:00");
  const file = path.join(await makeConfigDir(), "fixture.json");
  await writeFile(file, JSON.stringify({ route_url_presets: [utc, { ...offset, base_url: utc.base_url }] }));
  const store = await ConfigStore.load(file);
  try {
    expect(store.get().route_url_presets?.map(p => p.id)).toEqual(["offset"]);
    const imported = await store.importConfig({ route_url_presets: [utc, offset] });
    expect(imported.route_url_presets?.map(p => p.id)).toEqual(["utc", "offset"]);
  } finally { store.oauth.close(); }
});
