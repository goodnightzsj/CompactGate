import path from "node:path";
import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

it.each(["duplicate", "overflow", "lossless"] as const)("retains the legacy winner for %s without reversing lossless snapshots", async mode => {
  const file = path.join(await makeConfigDir(), "gateway.json");
  const rows = Array.from({length: mode === "overflow" ? 25 : 2}, (_, i) => ({
    id: "p" + i, kind: "codex_primary", base_url: "https://p" + (mode === "duplicate" ? 0 : i) + ".invalid",
    api_key: "synthetic-" + i
  }));
  await writeFile(file, JSON.stringify({route_url_presets: rows}));
  const store = await ConfigStore.load(file);
  try {
    const expected = mode === "lossless" ? rows : rows.slice(1).reverse();
    expect(store.get().route_url_presets?.map(p => [p.id, p.api_key])).toEqual(expected.map(p => [p.id, p.api_key]));
    const canonical = store.get();
    await store.importConfig(canonical);
    const reopened = await ConfigStore.load(file);
    try { expect(reopened.get().route_url_presets).toEqual(canonical.route_url_presets); }
    finally { reopened.oauth.close(); }
  } finally { store.oauth.close(); }
});
