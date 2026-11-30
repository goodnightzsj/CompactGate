import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore, DEFAULT_CONFIG } from "../src/server/config.js";
import { compactUpstreamBaseUrl } from "../src/server/routing.js";
import { summarizeConfigImport } from "../src/ui/config/config-import-summary.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

const codex = { id: "synthetic-codex", name: "Codex", config: { primary: { base_url: "https://codex.invalid/v1" } } };
const claude = { id: "synthetic-claude", name: "Claude", config: { claude: { base_url: "https://claude.invalid" } } };

it.each(["primary", " primary ", "split", undefined])("previews the effective Codex compact route in mode %s", async mode => {
  const config = { primary: { base_url: "https://primary.invalid/v1" },
    compact: { base_url: "https://compact.invalid/v1", upstream_mode: mode } };
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "gateway.json"));
  try {
    const saved = await store.importConfig(config);
    expect(summarizeConfigImport(config).codexCompactHost).toBe(new URL(compactUpstreamBaseUrl(saved)).host);
  } finally { store.oauth.close(); }
});

it.each([
  {claude:{base_url:"https://flat.invalid/v1"}, host:"flat.invalid"},
  {claude:{base_url:"https://flat.invalid", primary:{}, compact:{}}, host:"flat.invalid"},
  {claude:{base_url:"https://flat.invalid", primary:{base_url:"https://nested.invalid/v1"}}, host:"nested.invalid"},
  {claude:{base_url:"https://flat.invalid", compact:{base_url:"https://compact.invalid"}}, host:null}
])("previews the Claude host that an actual import activates: $host", async ({claude, host}) => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "gateway.json"));
  try {
    const preview = summarizeConfigImport({claude});
    const saved = await store.importConfig({claude});
    expect(preview.claudePrimaryHost).toBe(host ?? "默认或未声明");
    expect(new URL(saved.claude.primary.base_url).host).toBe(host ?? new URL(DEFAULT_CONFIG.claude.primary.base_url).host);
  } finally { store.oauth.close(); }
});

it.each([
  { name: "current scopes", config: { profile_scopes: { codex: { profiles: [codex] }, claude: { profiles: [claude] } } } },
  { name: "legacy mixed scopes", config: { profiles: [codex, claude] } },
  { name: "legacy plus empty scopes", config: { profiles: [codex, claude], profile_scopes: { codex: { profiles: [] }, claude: { profiles: [] } } } },
  { name: "populated scopes win", config: { profiles: [codex, claude], profile_scopes: { codex: { profiles: [{ ...codex, id: "other-1" }, { ...codex, id: "other-2" }] }, claude: { profiles: [] } } } },
  { name: "mixed runtime stays codex", config: { profiles: [{ ...codex, config: { ...codex.config, ...claude.config } }] } },
  { name: "compact and claude stays codex", config: { profiles: [{ ...codex, config: { compact: {}, ...claude.config } }] } },
  { name: "omitted config stays codex", config: { profiles: [{ id: "empty", name: "Empty" }] } },
  { name: "empty lists without migration", config: { profiles: [], profile_scopes: { codex: { profiles: [] }, claude: { profiles: [] } } } }
])("import preview matches the actual scoped profile counts for $name", async ({ config }) => {
  const summary = summarizeConfigImport(config);
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
  try {
    const imported = await store.importConfig(config);
    expect({ codex: summary.codexProfileCount, claude: summary.claudeProfileCount }).toEqual({
      codex: imported.profile_scopes!.codex!.profiles!.length,
      claude: imported.profile_scopes!.claude!.profiles!.length
    });
  } finally { store.oauth.close(); }
});
