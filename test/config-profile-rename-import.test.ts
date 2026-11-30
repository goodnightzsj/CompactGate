import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { CompactGateConfig, ConfigProfileScope } from "../src/shared/types.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";

const runtimeUrl = "https://runtime.synthetic.invalid/v1";
const savedUrl = "https://saved.synthetic.invalid/v1";

function route(config: CompactGateConfig, scope: ConfigProfileScope) {
  return scope === "codex" ? config.primary : config.claude.primary;
}

for (const scope of ["codex", "claude"] as const) {
  for (const active of [false, true]) {
    it(`preserves live ${scope} routes on a pure rename of ${active ? "active" : "inactive"} imported profile`, async () => {
      const app = await startApp();
      const profileId = `synthetic-${scope}`;
      const imported = {
        primary: { base_url: runtimeUrl, api_key: "synthetic-runtime-key", api_key_env: "" },
        claude: { primary: { base_url: runtimeUrl, api_key: "synthetic-runtime-key", api_key_env: "" } },
        profile_scopes: {
          [scope]: {
            active_profile_id: active ? profileId : null,
            profiles: [{
              id: profileId, name: "Before rename",
              config: scope === "codex"
                ? { primary: { base_url: savedUrl, api_key: "synthetic-saved-key", api_key_env: "" } }
                : { claude: { primary: { base_url: savedUrl, api_key: "synthetic-saved-key", api_key_env: "" } } }
            }]
          }
        }
      };
      const importedResponse = await fetchJson(app.url + "/api/config/import", "POST", imported);
      expect(importedResponse.response.status).toBe(200);
      const before = app.config.get();
      expect(route(before, scope).base_url).toBe(runtimeUrl);
      const storedBefore = before.profile_scopes![scope]!.profiles![0]!.config;

      const renamed = await fetchJson(app.url + "/api/config/profiles", "PATCH", {
        scope, profile_id: profileId, name: "After rename", revision: app.config.revision
      });
      expect(renamed.response.status).toBe(200);
      const after = app.config.get();
      const stored = after.profile_scopes![scope]!.profiles![0]!;
      expect(stored.name).toBe("After rename");
      expect(stored.config).toEqual(storedBefore);
      expect.soft(route(after, scope)).toEqual(route(before, scope));
      const disk = JSON.parse(await readFile(app.config.getConfigPath(), "utf8")) as CompactGateConfig;
      expect.soft(route(disk, scope)).toEqual(route(before, scope));
    });
  }

  it(`still applies an explicit config update to the active ${scope} profile`, async () => {
    const app = await startApp();
    await app.config.saveProfile(scope, "Active", {});
    const id = app.config.get().profile_scopes![scope]!.profiles![0]!.id;
    await app.config.applyProfile(scope, id);
    const response = await fetchJson(app.url + "/api/config/profiles", "PATCH", {
      scope, profile_id: id, name: "Renamed and updated", revision: app.config.revision,
      config: scope === "codex" ? { primary: { base_url: savedUrl } } : { claude: { primary: { base_url: savedUrl } } }
    });
    expect(response.response.status).toBe(200);
    expect(route(app.config.get(), scope).base_url).toBe(savedUrl);
  });
}
