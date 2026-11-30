import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { buildUpstreamUrlWithMode } from "../src/server/upstream-url.js";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { routeUrlSuggestions } from "../src/ui/config/RouteConfigPanel.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

const first = "https://relay.synthetic.invalid/v1?tenant=alpha/";
const second = "https://relay.synthetic.invalid/v1?tenant=alpha";

it("keeps credentials for query values with and without a terminal slash", async () => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  await store.patch({ primary: { base_url: first, api_key: "synthetic-first" } });
  await store.patch({ primary: { base_url: second, api_key: "synthetic-second" } });
  expect(buildUpstreamUrlWithMode(first, "/v1/responses", "", "replace-client-api-root").searchParams.get("tenant")).toBe("alpha/");
  expect(buildUpstreamUrlWithMode(second, "/v1/responses", "", "replace-client-api-root").searchParams.get("tenant")).toBe("alpha");
  const presets = store.get().route_url_presets!.filter(item => item.kind === "codex_primary");
  expect.soft(presets.map(item => [item.base_url, item.api_key])).toEqual(expect.arrayContaining([
    [first, "synthetic-first"], [second, "synthetic-second"]
  ]));
  expect.soft(routeUrlSuggestions(store.toPublicConfig(), "codex_primary")).toHaveLength(2);
});

for (const target of [second, "https://relay.synthetic.invalid/v1?tenant=beta", first + "/"] as const) {
  it(`drops an old hidden pool when choosing distinct query target ${target}`, async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
    await store.importConfig({
      primary: { base_url: first, api_key: "synthetic-first", api_key_env: "", api_keys: [
        { id: "old", label: "Old", enabled: true, api_key: "synthetic-old-pool" }
      ] },
      route_url_presets: [{ id: "target", kind: "codex_primary", base_url: target, api_key: "synthetic-target", api_key_env: "" }]
    });
    const draft = { ...formFromConfig(store.toPublicConfig()), codexPrimaryBaseUrl: target, codexPrimaryCredentialPresetId: "target" };
    const exported = applyDraftToConfigExport(store.get(), draft);
    await store.patch(formToPatch(draft));
    for (const result of [exported, store.get()]) {
      expect.soft(result.primary.api_key).toBe("synthetic-target");
      expect.soft(result.primary.api_keys ?? []).toEqual([]);
    }
  });
}

it("keeps the old hidden pool for an actual pathname-only trailing slash", async () => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  await store.importConfig({
    primary: { base_url: "https://relay.synthetic.invalid/v1", api_key: "synthetic-first", api_key_env: "", api_keys: [
      { id: "old", label: "Old", enabled: true, api_key: "synthetic-old-pool" }
    ] },
    route_url_presets: [{ id: "target", kind: "codex_primary", base_url: "https://relay.synthetic.invalid/v1/", api_key: "synthetic-target", api_key_env: "" }]
  });
  const draft = { ...formFromConfig(store.toPublicConfig()), codexPrimaryBaseUrl: "https://relay.synthetic.invalid/v1/", codexPrimaryCredentialPresetId: "target" };
  const exported = applyDraftToConfigExport(store.get(), draft);
  await store.patch(formToPatch(draft));
  for (const result of [exported, store.get()]) expect(result.primary.api_keys![0].api_key).toBe("synthetic-old-pool");
});
