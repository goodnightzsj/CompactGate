import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

it.each(["codex", "claude"] as const)("keeps independent %s preset credentials on profile creation and update", async scope => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "fixture.json"));
  const wrap = (routes: object) => scope === "codex" ? routes : { claude: routes };
  const route = { base_url: "https://compact.invalid", api_key: "runtime", api_key_env: "ACTIVE_ENV" };
  const preset = { id: "compact", kind: `${scope}_compact`, ...route, api_key: "saved", api_key_env: "SAVED_ENV" };
  const model = wrap({ primary: { model_override: "new-model" } });
  const binding = () => store.get().route_url_presets?.find(row => row.id === preset.id);
  try {
    await store.importConfig({ ...wrap({ compact: route }), route_url_presets: [preset] });
    const created = await store.saveProfile(scope, "Inactive", model);
    const id = created.profile_scopes![scope]!.profiles![0].id;
    expect.soft(binding()).toMatchObject({ api_key: "saved", api_key_env: "SAVED_ENV" });
    await store.patch({ route_url_presets: [preset] });
    await store.updateProfile(scope, id, undefined, model);
    expect.soft(binding()).toMatchObject({ api_key: "saved", api_key_env: "SAVED_ENV" });
    expect(store.get().profile_scopes![scope]!.active_profile_id).toBeNull();

    await store.updateProfile(scope, id, undefined, wrap({ compact: { credential_preset_id: preset.id, api_key: "" } }));
    expect(binding()).toMatchObject({ api_key: "", api_key_env: "SAVED_ENV" });
    const applied = await store.patch(wrap({ compact: { credential_preset_id: preset.id } }));
    expect((scope === "codex" ? applied : applied.claude).compact).toMatchObject({ api_key: "", api_key_env: "SAVED_ENV" });
  } finally { store.oauth.close(); }
});
