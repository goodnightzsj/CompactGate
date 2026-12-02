// @vitest-environment jsdom
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { RouteConfigPanel } from "../src/ui/config/RouteConfigPanel.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

let root: Root | undefined;
it.each([
  ["codex", "token"], ["claude", "token"],
  ["codex", "userinfo"], ["claude", "userinfo"],
  ["codex", "ordinary"], ["claude", "ordinary"]
] as const)("keeps one suggestion per saved %s %s URL when targets reorder", async (scope, carrier) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accounts: [] })));
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  const kind = `${scope}_primary`;
  const target = "https://third.invalid/v1";
  const url = (suffix: string) => carrier === "userinfo"
    ? `https://user:synthetic-${suffix}@relay.invalid/v1`
    : `https://relay.invalid/v1?${carrier === "token" ? "token" : "tenant"}=synthetic-${suffix}`;
  await store.importConfig({
    ...(scope === "codex" ? { primary: { base_url: "https://current.invalid/v1" } }
      : { claude: { primary: { base_url: "https://current.invalid/v1" } } }),
    route_url_presets: [
      { id: "masked-a", kind, base_url: url("a"), usage_count: 1, updated_at: "2026-11-29T02:00:00Z" },
      { id: "masked-b", kind, base_url: url("b"), usage_count: 1, updated_at: "2026-11-29T01:00:00Z" },
      { id: "third", kind, base_url: target, usage_count: 1, updated_at: "2026-11-29T00:00:00Z" }
    ]
  });
  const host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  const change = vi.fn();
  const render = (omitId?: string) => {
    const config = store.toPublicConfig();
    config.route_url_presets = config.route_url_presets.filter(preset => preset.id !== omitId);
    return <RouteConfigPanel config={config} form={formFromConfig(config)} scope={scope}
      onFormChange={change} onManageOAuth={() => {}} />;
  };
  await act(async () => root!.render(render()));
  const input = host.querySelector<HTMLInputElement>(`section[aria-label="${scope === "codex" ? "Codex" : "Claude"} 主路由"] input[role="combobox"]`)!;
  await act(async () => input.focus());
  const press = (key: string) => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('.route-url-suggestion[role="option"]')];
  expect(options()).toHaveLength(3);
  await press("ArrowDown");
  await store.patch(scope === "codex" ? { primary: { base_url: target } }
    : { claude: { primary: { base_url: target } } });
  await act(async () => root!.render(render()));
  const expected = store.toPublicConfig().route_url_presets.filter(preset => preset.kind === kind).slice(0, 8);
  expect(new Set(options().map(option => option.id)).size).toBe(options().length);
  expect.soft(options().map(option => option.querySelector("small")?.textContent))
    .toEqual(expected.map(preset => preset.base_url));
  const announcedUrl = document.getElementById(input.getAttribute("aria-activedescendant")!)!.querySelector("small")!.textContent;
  await press("Enter");
  const selected = change.mock.lastCall![0](formFromConfig(store.toPublicConfig()));
  expect(selected[scope === "codex" ? "codexPrimaryBaseUrl" : "claudePrimaryBaseUrl"])
    .toBe(announcedUrl);
  expect(selected[scope === "codex" ? "codexPrimaryCredentialPresetId" : "claudePrimaryCredentialPresetId"])
    .toBe("masked-a");
  await store.patch(formToPatch(selected));
  expect((scope === "codex" ? store.get().primary : store.get().claude.primary).base_url).toBe(url("a"));

  await act(async () => root!.render(render()));
  await press("ArrowDown");
  await act(async () => root!.render(render("masked-a")));
  expect(input.hasAttribute("aria-activedescendant")).toBe(false);
  await press("Enter");
  expect(change).toHaveBeenCalledOnce();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it.each([
  ["https://relay.invalid/tenant/Alpha/v1", "https://relay.invalid/tenant/alpha/v1"],
  ["https://relay.invalid/v1?tenant=alpha/", "https://relay.invalid/v1?tenant=alpha"]
])("offers distinct paths or queries: %s and %s", async (first, second) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accounts: [] })));
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  const urls = [first, second];
  for (const base_url of urls) await store.patch({ primary: { base_url, api_key: "synthetic-test-secret" } });
  const config = store.toPublicConfig();
  const change = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<RouteConfigPanel config={config} form={formFromConfig(config)}
    onFormChange={change} onManageOAuth={() => {}} scope="codex" />));
  await act(async () => host.querySelector<HTMLInputElement>('section[aria-label="Codex 主路由"] input[role="combobox"]')!.focus());
  const options = [...document.querySelectorAll<HTMLButtonElement>('.route-url-suggestion[role="option"]')];
  const offered = options.map(option => option.querySelector("small")?.textContent).filter(url => urls.includes(url ?? ""));
  expect(offered.sort()).toEqual(urls.sort());
  const selectedUrl = first;
  const option = options.find(item => item.querySelector("small")?.textContent === selectedUrl)!;
  await act(async () => option.click());
  expect(change).toHaveBeenCalledOnce();
  const next = change.mock.lastCall![0](formFromConfig(config));
  expect(next.codexPrimaryBaseUrl).toBe(selectedUrl);
  expect(next.codexPrimaryCredentialPresetId).toBe(config.route_url_presets.find(preset =>
    preset.kind === "codex_primary" && preset.base_url === selectedUrl)!.id);
});

it.each([
  ["codex", "query"], ["claude", "query"],
  ["codex", "credentials"], ["claude", "credentials"]
] as const)("clears saved pool handles on %s %s target change", async (scope, carrier) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accounts: [] })));
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  const oldUrl = carrier === "query" ? "https://relay.invalid/v1?tenant=alpha/" : "https://user:old-password@relay.invalid/v1";
  const targetUrl = carrier === "query" ? "https://relay.invalid/v1?tenant=alpha" : "https://user:new-password@relay.invalid/v1";
  const primary = { base_url: oldUrl, api_key: "synthetic-direct", api_keys: [
    { id: "old", label: "Old", enabled: true, api_key: "synthetic-pool" }
  ] };
  await store.importConfig({
    ...(scope === "codex" ? { primary } : { claude: { primary } }),
    route_url_presets: [{ id: "target", kind: `${scope}_primary`, base_url: targetUrl, api_key: "synthetic-target" }]
  });
  const config = store.toPublicConfig();
  const visibleTarget = config.route_url_presets.find(preset => preset.id === "target")!.base_url;
  const form = formFromConfig(config);
  const change = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<RouteConfigPanel config={config} form={form}
    onFormChange={change} onManageOAuth={() => {}} scope={scope} />));
  const label = scope === "codex" ? "Codex 主路由" : "Claude 主路由";
  await act(async () => host.querySelector<HTMLInputElement>(`section[aria-label="${label}"] input[role="combobox"]`)!.focus());
  const option = [...document.querySelectorAll<HTMLButtonElement>('.route-url-suggestion[role="option"]')]
    .find(item => item.querySelector("small")?.textContent === visibleTarget)!;
  await act(async () => option.click());
  const next = change.mock.lastCall![0](form);
  expect(next[scope === "codex" ? "codexPrimaryApiKeys" : "claudePrimaryApiKeys"]).toEqual([]);
});
