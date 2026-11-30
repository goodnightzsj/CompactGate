import { hash } from "node:crypto";
import { expect, it } from "vitest";
import { publicRouteUrl } from "../src/shared/route-url.js";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { routeUrlSuggestions } from "../src/ui/config/RouteConfigPanel.js";
import { fetchJson, postJson, startApp } from "./helpers/server-test-utils.js";

const secret = "synthetic-private-url-value";
const urls = [
  `https://synthetic-user:${secret}@relay.invalid/v1`,
  `https://${secret}@relay.invalid/v1`,
  `https://:${secret}@relay.invalid/v1`,
  `https://synthetic%40user:${secret}%2Fencoded@relay.invalid/v1`,
  `https://relay.invalid/v1?token=${secret}&tenant=a%20b&tenant=c/`,
  "https://relay.invalid/v1?tenant=a%20b&tenant=c/"
];

it.each(urls)("redacts public URLs and preserves four-route save/export: %s", async base_url => {
  const app = await startApp(base_url, base_url, { claude: { primary: { base_url }, compact: { base_url } } });
  await app.config.saveProfile("codex", "Codex URL", {});
  await app.config.saveProfile("claude", "Claude URL", {});
  const config = app.config.toPublicConfig();
  expect(JSON.stringify(config)).not.toContain(secret);
  const form = formFromConfig(config);
  const exported = applyDraftToConfigExport(app.config.get(), form);
  const paddedForm = { ...form, codexPrimaryBaseUrl: ` ${form.codexPrimaryBaseUrl} ` };
  expect(applyDraftToConfigExport(app.config.get(), paddedForm).primary.base_url).toBe(base_url);
  await app.config.patch({ ...formToPatch(form), route_url_presets: config.route_url_presets });
  for (const result of [exported, app.config.get()]) {
    for (const route of [result.primary, result.compact, result.claude.primary, result.claude.compact]) {
      expect(route.base_url).toBe(base_url);
    }
  }
  await app.config.saveProfile("codex", "Codex URL", formToPatch(form));
  await app.config.saveProfile("claude", "Claude URL", formToPatch(form));
  expect(JSON.stringify(app.config.get().profile_scopes)).toContain(base_url);
  for (const endpoint of ["/api/config", "/api/health"]) {
    const response = await fetch(app.url + endpoint);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(secret);
  }
  for (const path of ["/v1/responses", "/v1/responses/compact", "/anthropic/v1/messages"]) {
    const response = await postJson(app.url, "/api/test-route", { method: "POST", path, body: { model: "fixture" } });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(secret);
  }
  const backup = await fetch(app.url + "/api/config/export");
  expect(await backup.text()).toContain(base_url);
  await app.config.importConfig(exported);
  expect(app.config.get().primary.base_url).toBe(base_url);
});

it.each(["codexPrimary", "codexCompact", "claudePrimary", "claudeCompact"] as const)(
  "%s restores the selected URL owner before inheriting a pool", async prefix => {
    const first = `https://user:${secret}@relay.invalid/v1`;
    const second = "https://user:synthetic-other-password@relay.invalid/v1";
    const kind = prefix.replace(/(Primary|Compact)$/, part => `_${part.toLowerCase()}`);
    const route = { base_url: first, api_keys: [{ id: "old", label: "Old", enabled: true, api_key: "synthetic-old-key" }] };
    const app = await startApp();
    await app.config.importConfig({ primary: route, compact: route, claude: { primary: route, compact: route },
      route_url_presets: [first, second].map((base_url, index) => ({ id: `preset-${index}`, kind, base_url, api_key: `synthetic-${index}` })) });
    const config = app.config.toPublicConfig();
    const suggestions = routeUrlSuggestions(config, kind as "codex_primary");
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0].baseUrl).toBe(suggestions[1].baseUrl);
    expect(suggestions[0].baseUrlIdentity).not.toBe(suggestions[1].baseUrlIdentity);
    for (const selected of [0, 1]) {
      const form = { ...formFromConfig(config), [`${prefix}BaseUrl`]: publicRouteUrl(first), [`${prefix}CredentialPresetId`]: `preset-${selected}` };
      const exported = applyDraftToConfigExport(app.config.get(), form);
      const routes = prefix.startsWith("codex") ? exported : exported.claude;
      const target = prefix.endsWith("Primary") ? routes.primary : routes.compact;
      expect(target.base_url).toBe(selected ? second : first);
      expect(target.api_keys?.length ?? 0).toBe(selected ? 0 : 1);
    }
    const form = { ...formFromConfig(config), [`${prefix}BaseUrl`]: publicRouteUrl(first), [`${prefix}CredentialPresetId`]: "preset-1" };
    await app.config.patch(formToPatch(form));
    const routes = prefix.startsWith("codex") ? app.config.get() : app.config.get().claude;
    const target = prefix.endsWith("Primary") ? routes.primary : routes.compact;
    expect(target.base_url).toBe(second);
    expect(target.api_keys ?? []).toEqual([]);
  });

it("rejects edited masked targets without leaking or transferring hidden credentials", async () => {
  const app = await startApp(urls[0]);
  const config = app.config.toPublicConfig();
  const form = { ...formFromConfig(config), codexPrimaryBaseUrl: config.primary.base_url.replace("relay.invalid", "different.invalid") };
  const response = await fetchJson(app.url + "/api/config", "PATCH", formToPatch(form));
  expect(response.response.status).toBe(400);
  expect(app.config.get().primary.base_url).toBe(urls[0]);
  expect(() => applyDraftToConfigExport(app.config.get(), form)).toThrow("redacted credentials");
  await app.config.patch({ primary: { base_url: "https://different.invalid/v1" } });
  expect(app.config.get().primary.base_url).toBe("https://different.invalid/v1");
});

it("masks legacy autogenerated IDs while keeping ordinary custom IDs unchanged", async () => {
  const base_url = urls[0];
  const slug = base_url.toLowerCase().replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  const oldId = `codex_primary-${slug}-${hash("sha1", base_url, "hex").slice(0, 8)}`;
  const app = await startApp();
  await app.config.importConfig({ route_url_presets: [
    { id: oldId, kind: "codex_primary", base_url, api_key: "synthetic-key" },
    { id: "custom-id", kind: "claude_primary", base_url, api_key: "synthetic-key" }
  ] });
  const presets = app.config.toPublicConfig().route_url_presets;
  expect(JSON.stringify(presets)).not.toContain(secret);
  expect(presets.some(preset => preset.id === "custom-id")).toBe(true);
  const preset = presets.find(preset => preset.kind === "codex_primary")!;
  expect(preset.id).not.toBe(oldId);
  await app.config.patch({ primary: { base_url: preset.base_url, credential_preset_id: preset.id } });
  expect(app.config.get().primary.base_url).toBe(base_url);
});
