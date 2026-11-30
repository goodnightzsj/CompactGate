import { expect, it } from "vitest";
import { postJson, startApp } from "./helpers/server-test-utils.js";

it.each([
  { scope: "codex", explicitName: false },
  { scope: "codex", explicitName: true },
  { scope: "claude", explicitName: false },
  { scope: "claude", explicitName: true }
] as const)(
  "keeps imported same-name $scope profiles editable by ID (explicit name: $explicitName)",
  async ({ scope, explicitName }) => {
    const app = await startApp();
    try {
      await app.config.saveProfile(scope, "Synthetic A", {});
      await app.config.saveProfile(scope, "Synthetic B", {});
      const exported = app.config.get();
      const state = exported.profile_scopes![scope]!;
      const [first, second] = state.profiles!;
      second.name = first.name;
      const imported = await postJson(app.url, "/api/config/import", exported);
      expect(imported.status).toBe(200);
      const applied = await postJson(app.url, "/api/config/profiles/apply", { scope, profile_id: second.id });
      expect(applied.status).toBe(200);
      const firstBefore = app.config.get().profile_scopes![scope]!.profiles![0];
      const response = await fetch(`${app.url}/api/config/profiles`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope, profile_id: second.id, revision: app.config.revision,
          ...(explicitName ? { name: second.name } : {}),
          config: scope === "codex" ? { primary: { model_override: "synthetic-edit" } }
            : { claude: { primary: { model_override: "synthetic-edit" } } } })
      });
      const payload = await response.json();
      expect({ status: response.status, error: payload.error }).toEqual({ status: 200, error: undefined });
      const after = app.config.get();
      const profiles = after.profile_scopes![scope]!.profiles!;
      expect(profiles[0]).toEqual(firstBefore);
      expect(profiles[1]).toMatchObject({ id: second.id, name: second.name,
        config: scope === "codex" ? { primary: { model_override: "synthetic-edit" } }
          : { claude: { primary: { model_override: "synthetic-edit" } } } });
      expect((scope === "codex" ? after.primary : after.claude!.primary).model_override)
        .toBe("synthetic-edit");
    } finally { await app.close(); }
  }
);

it.each(["codex", "claude"] as const)(
  "accepts the same by-ID %s edit after an import with distinct display names",
  async scope => {
    const app = await startApp();
    try {
      await app.config.saveProfile(scope, "Synthetic A", {});
      await app.config.saveProfile(scope, "Synthetic B", {});
      const exported = app.config.get();
      const second = exported.profile_scopes![scope]!.profiles![1];
      expect((await postJson(app.url, "/api/config/import", exported)).status).toBe(200);
      expect((await postJson(app.url, "/api/config/profiles/apply", { scope, profile_id: second.id })).status).toBe(200);
      const response = await fetch(`${app.url}/api/config/profiles`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope, profile_id: second.id, revision: app.config.revision,
          config: scope === "codex" ? { primary: { model_override: "synthetic-edit" } }
            : { claude: { primary: { model_override: "synthetic-edit" } } } })
      });
      expect(response.status).toBe(200);
      const beforeRename = app.config.get();
      const revision = app.config.revision;
      const duplicate = await fetch(`${app.url}/api/config/profiles`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope, profile_id: second.id, name: "Synthetic A", revision })
      });
      expect(duplicate.status).toBe(400);
      expect(await duplicate.json()).toMatchObject({ error: "Profile name already exists." });
      expect(app.config.revision).toBe(revision);
      expect(app.config.get()).toEqual(beforeRename);
      const renamed = await fetch(`${app.url}/api/config/profiles`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope, profile_id: second.id, name: "Synthetic C", revision })
      });
      expect(renamed.status).toBe(200);
      expect(app.config.get().profile_scopes![scope]!.profiles![1]).toMatchObject({
        id: second.id, name: "Synthetic C", config: beforeRename.profile_scopes![scope]!.profiles![1].config
      });
    } finally { await app.close(); }
  }
);
