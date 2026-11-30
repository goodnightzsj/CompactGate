import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { CompactGateConfig } from "../src/shared/types.js";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";

for (const scope of ["codex", "claude"] as const) {
  for (const action of ["logging", "form-logging", "form-pool-defaults", "other-scope", "stored-profile", "own-scope", "same-runtime"] as const) {
    it(`${scope}: ${action} changes only the intended active profile`, async () => {
      const app = await startApp();
      const runtimeRoute = { base_url: "https://runtime.synthetic.invalid/v1", api_key: "synthetic-runtime-key", api_key_env: "",
        ...(action === "form-pool-defaults" ? { api_keys: [{ id: "synthetic-pool", label: "Pool", api_key: "synthetic-pool-key", enabled: true }] } : {}) };
      const storedRoute = action === "same-runtime" ? runtimeRoute
        : { base_url: "https://stored.synthetic.invalid/v1", api_key: "synthetic-stored-key", api_key_env: "" };
      const profileId = `synthetic-${scope}`;
      expect((await fetchJson(app.url + "/api/config/import", "POST", {
        primary: runtimeRoute,
        claude: { primary: runtimeRoute },
        profile_scopes: { [scope]: {
          active_profile_id: profileId,
          profiles: [{ id: profileId, name: "Imported", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
            config: scope === "codex" ? { primary: storedRoute } : { claude: { primary: storedRoute } } }]
        } }
      })).response.status).toBe(200);
      const before = app.config.get().profile_scopes![scope]!.profiles![0]!;
      if ((action === "form-logging" || action === "form-pool-defaults")) {
        const exported = applyDraftToConfigExport(app.config.get(), { ...formFromConfig(app.config.toPublicConfig()), loggingKeepRecent: 321 });
        expect.soft(exported.profile_scopes![scope]!.profiles![0]).toEqual(before);
      }
      const replacementRoute = { base_url: "https://replacement.synthetic.invalid/v1", api_key: "synthetic-replacement-key", api_key_env: "" };
      const replacementConfig = scope === "codex" ? { ...before.config, primary: replacementRoute }
        : { ...before.config, claude: { ...("claude" in before.config ? before.config.claude : {}), primary: replacementRoute } };
      const patch = action === "logging" || action === "same-runtime" ? { logging: { keep_recent: 321 } }
        : (action === "form-logging" || action === "form-pool-defaults") ? formToPatch({ ...formFromConfig(app.config.toPublicConfig()), loggingKeepRecent: 321 })
        : action === "stored-profile" ? { profile_scopes: { [scope]: { profiles: [{ ...before, config: replacementConfig }] } } }
        : (action === "own-scope" ? scope === "codex" : scope === "claude")
          ? { primary: { model_override: "synthetic-changed-model" } }
          : { claude: { primary: { model_override: "synthetic-changed-model" } } };
      expect((await fetchJson(app.url + "/api/config", "PATCH", { ...patch, revision: app.config.revision })).response.status).toBe(200);
      const disk = JSON.parse(await readFile(app.config.getConfigPath(), "utf8")) as CompactGateConfig;
      const after = app.config.get().profile_scopes![scope]!.profiles![0]!;
      if (action === "own-scope") {
        expect(after.config).toMatchObject(scope === "codex"
          ? { primary: { ...runtimeRoute, model_override: "synthetic-changed-model" } }
          : { claude: { primary: { ...runtimeRoute, model_override: "synthetic-changed-model" } } });
      } else if (action === "stored-profile") {
        expect.soft(after.config).toMatchObject(replacementConfig);
        expect.soft(disk.profile_scopes![scope]!.profiles![0]!.config).toMatchObject(replacementConfig);
      } else {
        expect.soft(after).toEqual(before);
        expect.soft(disk.profile_scopes![scope]!.profiles![0]).toEqual(before);
      }
    });
  }
}
