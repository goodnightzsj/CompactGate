import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { buildPublicConfig } from "../src/server/config-public.js";
import { mergeRuntimeConfig } from "../src/server/config-runtime.js";
import { enabledApiKeyPool } from "../src/server/credentials.js";
import { formAfterConfigConflict, formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";

it.each(["codex", "claude"] as const)("rebases a %s pool rename without reviving a disabled key or reverting its order", scope => {
  const config = structuredClone(DEFAULT_CONFIG);
  const route = scope === "codex" ? config.primary : config.claude.primary;
  const field = scope === "codex" ? "codexPrimaryApiKeys" : "claudePrimaryApiKeys";
  route.api_keys = ["a", "b"].map(id => ({ id, label: id, api_key: "fixture-" + id, priority: 0, enabled: true }));
  const snapshot = (revision: string) => buildPublicConfig({ config, revision, configPath: "synthetic.json", lastSavedAt: null });
  const original = snapshot("a");
  const draft = formFromConfig(original);
  draft[field][1].label = "renamed b";
  route.api_keys[0].enabled = false;
  route.api_keys[1].priority = 55;
  route.api_keys.reverse();
  const current = snapshot("b");
  const patch = formToPatch(formAfterConfigConflict(draft, original, current));
  const saved = mergeRuntimeConfig(config, patch);
  const next = scope === "codex" ? saved.primary : saved.claude.primary;
  expect(enabledApiKeyPool(next).map(row => row.id)).toEqual(["b"]);
  expect(next.api_keys).toMatchObject([{ id: "b", label: "renamed b", priority: 55 }, { id: "a", enabled: false }]);
});
