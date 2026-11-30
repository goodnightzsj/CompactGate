import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

const kinds = ["codex_primary", "codex_compact", "claude_primary", "claude_compact"] as const;
const url = "https://same.synthetic.invalid/v1";

it.each(kinds.flatMap(kind => (["clear", "replace"] as const).map(edit => ({ kind, edit }))))(
  "persists an explicit $kind preset $edit even when runtime credentials stay equal", async ({ kind, edit }) => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
    const scope = kind.startsWith("claude_") ? "claude" : "codex";
    const route = kind.endsWith("_primary") ? "primary" : "compact";
    const prefix = `${scope}${route === "primary" ? "Primary" : "Compact"}` as const;
    const routePatch = (value: Record<string, unknown>) => scope === "codex" ? { [route]: value } : { claude: { [route]: value } };
    const desiredKey = edit === "clear" ? "" : "synthetic-replacement";
    try {
      await store.patch(routePatch({ base_url: url, api_key: desiredKey, api_key_env: "" }));
      await store.saveProfile(scope, "Alternate", routePatch({ api_key: "synthetic-preset-old" }));
      const baseline = store.toPublicConfig();
      const selected = baseline.route_url_presets.find(preset => preset.kind === kind && preset.base_url === url)!;
      const form = {
        ...formFromConfig(baseline), [`${prefix}CredentialPresetId`]: selected.id,
        ...(edit === "clear" ? { [`clear${prefix[0].toUpperCase()}${prefix.slice(1)}ApiKey`]: true }
          : { [`${prefix}ApiKey`]: desiredKey })
      };
      const exported = applyDraftToConfigExport(store.get(), form);
      expect(exported.route_url_presets!.find(preset => preset.id === selected.id)!.api_key).toBe(desiredKey);
      await store.patch(JSON.parse(JSON.stringify(formToPatch(form))));
      const currentRoute = () => scope === "codex" ? store.get()[route] : store.get().claude[route];
      expect(currentRoute().api_key).toBe(desiredKey);
      expect(store.get().route_url_presets!.find(preset => preset.id === selected.id)!.api_key).toBe(desiredKey);
      await store.patch(routePatch({ base_url: "https://other.synthetic.invalid/v1", api_key: "synthetic-other" }));
      await store.patch(routePatch({ credential_preset_id: selected.id }));
      expect(currentRoute().api_key).toBe(desiredKey);
    } finally { store.oauth.close(); }
  }
);

it.each(kinds)("preserves an explicit env-only edit and independent preset key for %s", async kind => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  const scope = kind.startsWith("claude_") ? "claude" : "codex";
  const route = kind.endsWith("_primary") ? "primary" : "compact";
  const routePatch = (value: Record<string, unknown>) => scope === "codex" ? { [route]: value } : { claude: { [route]: value } };
  try {
    await store.patch(routePatch({ base_url: url, api_key: "synthetic-runtime", api_key_env: "SYNTHETIC_CURRENT_ENV" }));
    await store.saveProfile(scope, "Alternate env", routePatch({ api_key_env: "SYNTHETIC_OLD_ENV" }));
    const selected = store.get().route_url_presets!.find(preset => preset.kind === kind)!;
    await store.patch({
      ...routePatch({ credential_preset_id: selected.id, api_key_env: " SYNTHETIC_CURRENT_ENV " }),
      route_url_presets: [{ ...selected, api_key: "synthetic-independent", api_key_env: "SYNTHETIC_PRESET_ENV" }]
    });
    expect(store.get().route_url_presets!.find(preset => preset.id === selected.id)).toMatchObject({
      api_key: "synthetic-independent", api_key_env: "SYNTHETIC_CURRENT_ENV"
    });
  } finally { store.oauth.close(); }
});

it("accepts a public alias for the same-value edit in both export and save", async () => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  try {
    await store.importConfig({ primary: { base_url: url, api_key: "", api_key_env: "" }, route_url_presets: [{
      id: "codex_primary-old-host-deadbeef", kind: "codex_primary", base_url: url, api_key: "synthetic-old", api_key_env: ""
    }] });
    const baseline = store.toPublicConfig();
    const id = baseline.route_url_presets[0].id;
    expect(id).toMatch(/^preset-/);
    const form = { ...formFromConfig(baseline), codexPrimaryCredentialPresetId: id, clearCodexPrimaryApiKey: true };
    expect(applyDraftToConfigExport(store.get(), form).route_url_presets![0].api_key).toBe("");
    await store.patch(formToPatch(form));
    expect(store.get().route_url_presets!.find(preset => preset.kind === "codex_primary")!.api_key).toBe("");
  } finally { store.oauth.close(); }
});

it.each([{}, { primary: { api_key: "synthetic-runtime" } }])("keeps an independent preset without an explicit binding (%j)", async patch => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  try {
    await store.patch({ primary: { base_url: url, api_key: "synthetic-runtime", api_key_env: "" } });
    await store.saveProfile("codex", "Alternate", { primary: { api_key: "synthetic-preset" } });
    const selected = store.toPublicConfig().route_url_presets.find(preset => preset.kind === "codex_primary")!;
    await store.patch({ ...patch, logging: { keep_recent: 251 } });
    expect(store.get().route_url_presets!.find(preset => preset.id === selected.id)!.api_key).toBe("synthetic-preset");
    await store.patch({ primary: { credential_preset_id: selected.id } });
    expect(store.get().primary.api_key).toBe("synthetic-preset");
  } finally { store.oauth.close(); }
});

it("does not persist an explicit edit superseded by an active profile switch", async () => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  try {
    await store.patch({ primary: { base_url: url, api_key: "synthetic-runtime", api_key_env: "" } });
    await store.saveProfile("codex", "Current", {});
    await store.saveProfile("codex", "Next", { primary: { base_url: "https://other.synthetic.invalid/v1", api_key: "synthetic-other" } });
    const nextProfile = store.get().profile_scopes!.codex!.profiles!.find(profile => profile.name === "Next")!;
    const selected = store.toPublicConfig().route_url_presets.find(preset => preset.kind === "codex_primary" && preset.base_url === url)!;
    await store.patch({ profile_scopes: { codex: { active_profile_id: nextProfile.id } },
      primary: { credential_preset_id: selected.id, api_key: "" } });
    expect(store.get().primary.api_key).toBe("synthetic-other");
    expect(store.get().route_url_presets!.find(preset => preset.id === selected.id)!.api_key).toBe("synthetic-runtime");
  } finally { store.oauth.close(); }
});
