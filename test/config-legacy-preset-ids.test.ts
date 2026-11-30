import { hash } from "node:crypto";
import { expect, it } from "vitest";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { startApp } from "./helpers/server-test-utils.js";

const secret = "r18-legacy-secret";
const originalUrl = `https://user:${secret}@relay.invalid/v1`;
function legacyId(kind: string, baseUrl = originalUrl) {
  const slug = baseUrl.toLowerCase().replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 48);
  return `${kind}-${slug}-${hash("sha1", baseUrl, "hex").slice(0, 8)}`;
}

it.each([originalUrl, "https://relay.invalid/v2", "https://user:replacement-secret@relay.invalid/v1"]
  .flatMap(base_url => ["", "-2"].map(suffix => ({ base_url, suffix }))))(
  "hides the original credential after a URL edit ($base_url, suffix=$suffix), without rewriting its stored ID",
  async ({ base_url, suffix }) => {
    const app = await startApp();
    const id = legacyId("codex_primary") + suffix;
    await app.config.importConfig({ route_url_presets: [{ id, kind: "codex_primary", base_url, api_key: "synthetic-key" }] });
    const response = await fetch(`${app.url}/api/config`);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(secret);
    const publicPreset = app.config.toPublicConfig().route_url_presets[0];
    expect(publicPreset.id).not.toBe(id);
    expect(app.config.get().route_url_presets![0].id).toBe(id);
    await app.config.patch({ route_url_presets: [publicPreset] });
    expect(app.config.get().route_url_presets!.find(preset => preset.id === id)?.api_key).toBe("synthetic-key");
    for (const credential_preset_id of [id, publicPreset.id]) {
      await app.config.patch({ primary: { base_url: publicPreset.base_url, credential_preset_id } });
      expect(app.config.get().primary).toMatchObject({ base_url, api_key: "synthetic-key" });
    }
  });

it.each(["codexPrimary", "codexCompact", "claudePrimary", "claudeCompact"] as const)(
  "%s exports and imports the selected public alias using its exact revision snapshot", async prefix => {
    const kind = prefix.replace(/(Primary|Compact)$/, part => `_${part.toLowerCase()}`);
    const first = `https://user:${secret}@relay.invalid/v2`;
    const second = "https://user:another-secret@relay.invalid/v2";
    const app = await startApp();
    await app.config.importConfig({ route_url_presets: [first, second].map((base_url, index) => ({
      id: legacyId(kind, `${originalUrl}/${index}`), kind, base_url, api_key: `synthetic-${index}`,
      api_key_env: `SYNTHETIC_${index}`
    })) });
    const baseline = app.config.toPublicConfig();
    for (const index of [0, 1]) {
      const selected = baseline.route_url_presets.find(preset => preset.api_key_env === `SYNTHETIC_${index}`)!;
      const form = { ...formFromConfig(baseline), [`${prefix}BaseUrl`]: selected.base_url,
        [`${prefix}CredentialPresetId`]: selected.id };
      const exported = applyDraftToConfigExport(app.config.get(baseline.revision), form);
      const routes = prefix.startsWith("claude") ? exported.claude : exported;
      expect(prefix.endsWith("Primary") ? routes.primary : routes.compact).toMatchObject({
        base_url: index ? second : first, api_key: `synthetic-${index}`, api_key_env: `SYNTHETIC_${index}`
      });
      // Saving the draft also records the other live routes; the imported presets retain their own IDs and credentials.
      for (const {id, base_url, api_key, api_key_env} of app.config.get().route_url_presets!) {
        expect(exported.route_url_presets!.find(preset => preset.id === id)).toMatchObject({base_url, api_key, api_key_env});
      }
      if (index === 1) {
        await app.config.patch(formToPatch(form));
        const saved = prefix.startsWith("claude") ? app.config.get().claude : app.config.get();
        expect(prefix.endsWith("Primary") ? saved.primary : saved.compact).toMatchObject({ base_url: second, api_key: "synthetic-1" });
        await app.config.importConfig(exported);
      }
    }
  });

it("rejects public ID collisions without mutating the saved config", async () => {
  const app = await startApp();
  const preset = { id: legacyId("codex_primary"), kind: "codex_primary", base_url: originalUrl, api_key: "synthetic" };
  await app.config.importConfig({ route_url_presets: [preset] });
  const before = app.config.get();
  const alias = app.config.toPublicConfig().route_url_presets[0].id;
  await expect(app.config.importConfig({ route_url_presets: [preset,
    { ...preset, id: alias, base_url: "https://other.invalid/v1" }] })).rejects.toThrow("public URL preset ids must be unique");
  expect(app.config.get()).toEqual(before);
});
