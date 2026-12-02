import { expect, it } from "vitest";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import { formFromConfig } from "../src/ui/config/config-form-state.js";
import { fetchJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["flat", "nested"].flatMap(shape => ["replace", "clear", "env_only", "url_only"].map(edit => ({ shape, edit }))))(
  "records explicit Claude credentials for a $shape $edit URL edit", async ({ shape, edit }) => {
    const app = await startApp();
    const base_url = "https://destination.synthetic.invalid";
    const previous = { base_url: "https://previous.synthetic.invalid", api_key: "synthetic-previous", api_key_env: "PREVIOUS_ENV" };
    const saved = { api_key: "synthetic-saved", api_key_env: "SAVED_ENV" };
    const presets = (["primary", "compact"] as const).map(route => ({ id: `destination-${route}`,
      kind: `claude_${route}`, base_url, ...saved }));
    await app.config.importConfig({ claude: { primary: previous, compact: previous }, route_url_presets: presets });
    const edits = edit === "replace" ? { api_key: "synthetic-current", api_key_env: "CURRENT_ENV" }
      : edit === "clear" ? { api_key: "", api_key_env: "" } : edit === "env_only" ? { api_key_env: "CURRENT_ENV" } : {};
    const routePatch = { base_url, ...edits };
    const patch = { claude: shape === "flat" ? routePatch : { primary: routePatch, compact: routePatch } };
    const preview = app.config.previewPatch(patch, app.config.revision);
    for (const preset of presets) expect.soft(preview.route_url_presets!.find(item => item.id === preset.id))
      .toMatchObject({ ...saved, ...edits });
    const response = await fetchJson(app.url + "/api/config", "PATCH", { ...patch, revision: app.config.revision });
    expect(response.response.status).toBe(200);
    for (const preset of presets) expect.soft(app.config.get().route_url_presets!.find(item => item.id === preset.id))
      .toMatchObject({ ...saved, ...edits });
    await app.config.patch({ claude: { primary: previous, compact: previous } });
    await app.config.patch({ claude: { primary: { credential_preset_id: "destination-primary" },
      compact: { credential_preset_id: "destination-compact" } } });
    for (const route of ["primary", "compact"] as const) expect.soft(app.config.get().claude[route])
      .toMatchObject({ base_url, ...saved, ...edits });
  }
);

it.each(["codex", "claude"] as const)("preserves the %s saved URL credential on an unrelated log edit and draft export", async scope => {
  const url = "https://same.synthetic.invalid/v1";
  const app = await startApp(url, undefined, {
    primary: { api_key: "synthetic-runtime" },
    claude: { primary: { base_url: url, api_key: "synthetic-runtime" } }
  });
  const patch = scope === "codex" ? { primary: { api_key: "synthetic-history" } }
    : { claude: { primary: { api_key: "synthetic-history" } } };
  await app.config.saveProfile(scope, "Saved alternate credential", patch);
  const stored = app.config.get().profile_scopes![scope]!.profiles![0]!;
  await app.config.deleteProfile(scope, stored.id);
  const kind = `${scope}_primary`;
  const preset = () => app.config.get().route_url_presets!.find(item => item.kind === kind && item.base_url === url)!;
  expect(preset().api_key).toBe("synthetic-history");
  const form = { ...formFromConfig(app.config.toPublicConfig()), loggingKeepRecent: 456 };
  const backup = applyDraftToConfigExport(app.config.get(), form);
  expect.soft(backup.route_url_presets!.find(item => item.kind === kind && item.base_url === url)!.api_key)
    .toBe("synthetic-history");
  await app.config.patch({ logging: { keep_recent: 456 } });
  expect.soft(preset().api_key).toBe("synthetic-history");
});

it.each(["synthetic-explicit-replacement", ""])("persists explicit preset credential %s and uses it after reselecting", async api_key => {
  const seen: unknown[] = [];
  const upstream = await startUpstream((req, res) => {
    seen.push(req.headers.authorization);
    writeJsonResponse(res, { object: "list", data: [] });
  });
  const app = await startApp(upstream.url, undefined, { primary: { api_key: "synthetic-runtime" } });
  const preset = app.config.get().route_url_presets!.find(item => item.kind === "codex_primary")!;
  const response = await fetchJson(app.url + "/api/config", "PATCH", {
    revision: app.config.revision, route_url_presets: [{ ...preset, api_key }]
  });
  expect(response.response.status).toBe(200);
  expect.soft(app.config.get().route_url_presets!.find(item => item.id === preset.id)!.api_key).toBe(api_key);
  await app.config.patch({ primary: { base_url: "https://other.synthetic.invalid/v1", api_key: "" } });
  await app.config.patch({ primary: { credential_preset_id: preset.id } });
  const models = await fetch(app.url + "/v1/models");
  expect(models.status).toBe(200);
  await models.text();
  expect(seen).toEqual([api_key ? `Bearer ${api_key}` : undefined]);
});

it.each(["codex_primary", "codex_compact", "claude_primary", "claude_compact"] as const)(
  "syncs only real %s credential changes and lets an edited runtime win", async kind => {
    const app = await startApp();
    const patchRoute = (value: Record<string, unknown>) => kind.startsWith("claude_")
      ? { claude: { [kind.endsWith("_primary") ? "primary" : "compact"]: value } }
      : { [kind.endsWith("_primary") ? "primary" : "compact"]: value };
    const url = "https://precedence.synthetic.invalid/v1";
    await app.config.patch(patchRoute({ base_url: url, api_key: "before", api_key_env: "BEFORE_ENV" }));
    const getPreset = () => app.config.get().route_url_presets!.find(entry => entry.kind === kind && entry.base_url.replace(/\/$/, "") === url)!;
    const before = getPreset();
    await app.config.patch({ ...patchRoute({ base_url: url + "/", model_override: "different-model" }),
      route_url_presets: [{ ...before, api_key: "preset-edit", api_key_env: "PRESET_ENV" }] });
    expect(getPreset()).toMatchObject({ api_key: "preset-edit", api_key_env: "PRESET_ENV", usage_count: before.usage_count + 1 });
    await app.config.patch({ ...patchRoute({ api_key: "runtime-edit", api_key_env: "RUNTIME_ENV" }),
      route_url_presets: [{ ...before, api_key: "simultaneous-preset-edit" }] });
    const next = app.config.get().route_url_presets!.find(entry => entry.kind === kind)!;
    expect(next).toMatchObject({ api_key: "runtime-edit", api_key_env: "RUNTIME_ENV", usage_count: before.usage_count + 1 });
  }
);

it("typing a saved URL neither selects its key nor overwrites the preset with the previous connection's key", async () => {
  const app = await startApp();
  const base_url = "https://typed.synthetic.invalid/v1";
  await app.config.patch({ primary: { base_url, api_key: "target-key", api_key_env: "TARGET_ENV" } });
  await app.config.patch({ primary: { base_url: "https://other.synthetic.invalid/v1", api_key: "other-key", api_key_env: "OTHER_ENV" } });
  const next = await app.config.patch({ primary: { base_url } });
  expect(next.primary.api_key).toBe("other-key");
  const preset = next.route_url_presets!.find(row => row.kind === "codex_primary" && row.base_url === base_url)!;
  expect(preset).toMatchObject({ api_key: "target-key", api_key_env: "TARGET_ENV" });
  expect((await app.config.patch({ primary: { credential_preset_id: preset.id } })).primary.api_key).toBe("target-key");
});
