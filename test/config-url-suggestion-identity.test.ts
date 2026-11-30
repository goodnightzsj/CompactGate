import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { routeUrlSuggestions } from "../src/ui/config/RouteConfigPanel.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

describe("Studio URL suggestion identity", () => {
  it.each(["path", "query"] as const)("keeps distinct case-sensitive %s preset targets selectable", async kind => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const upper = kind === "path" ? "https://relay.invalid/tenant/Alpha/v1" : "https://relay.invalid/v1?tenant=Alpha";
    const lower = kind === "path" ? "https://relay.invalid/tenant/alpha/v1" : "https://relay.invalid/v1?tenant=alpha";
    await store.patch({ primary: { base_url: upper, api_key: "synthetic-upper" } });
    await store.patch({ primary: { base_url: lower, api_key: "synthetic-lower" } });
    const publicConfig = store.toPublicConfig();
    const saved = publicConfig.route_url_presets.filter(preset => preset.kind === "codex_primary" && [upper, lower].includes(preset.base_url));
    expect(saved.map(preset => preset.base_url).sort()).toEqual([upper, lower].sort());
    expect(new Set(saved.map(preset => preset.id)).size).toBe(2);
    const visible = routeUrlSuggestions(publicConfig, "codex_primary").filter(preset => [upper, lower].includes(preset.baseUrl));
    expect(visible.map(preset => preset.baseUrl).sort()).toEqual([upper, lower].sort());
  });

  it("keeps normal distinct hosts selectable", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const urls = ["https://one.invalid/v1", "https://two.invalid/v1"];
    for (const base_url of urls) await store.patch({ primary: { base_url, api_key: "synthetic-control" } });
    expect(routeUrlSuggestions(store.toPublicConfig(), "codex_primary")
      .filter(preset => urls.includes(preset.baseUrl)).map(preset => preset.baseUrl).sort()).toEqual(urls);
  });

  it("still normalizes host case and trailing slashes", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const urls = ["https://RELAY.invalid/tenant/Alpha/v1", "https://relay.invalid/tenant/Alpha/v1/"];
    for (const base_url of urls) await store.patch({ primary: { base_url, api_key: "synthetic-control" } });
    expect(routeUrlSuggestions(store.toPublicConfig(), "codex_primary")
      .filter(preset => preset.baseUrl.includes("/tenant/Alpha/"))).toHaveLength(1);
  });
});
