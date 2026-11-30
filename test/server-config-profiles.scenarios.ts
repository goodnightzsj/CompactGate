import { describe, expect, it } from "vitest";
import type { PublicConfig } from "../src/shared/types.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";

describe("CompactGate config API", () => {
  it("rejects a cross-scope copy confirmed against an outdated source", async () => {
    const { url } = await startApp();
    const api = url + "/api/config/profiles";
    const { body: preview } = await fetchJson<PublicConfig>(api, "POST", { name: "Source",
      config: { primary: { base_url: "https://old.invalid", api_key: "synthetic-old" } } });
    const profile_id = preview.profiles[0].id;
    const { body: latest } = await fetchJson<PublicConfig>(api, "PATCH", { profile_id,
      config: { primary: { base_url: "https://new.invalid", api_key: "synthetic-new" } } });
    const copy = { profile_id, target_scope: "claude", name: "Copy" };
    expect((await fetchJson(api + "/duplicate", "POST", { ...copy, revision: preview.revision })).response.status).toBe(409);
    expect((await fetchJson<PublicConfig>(url + "/api/config", "GET")).body).toEqual(latest);
    const { body: saved } = await fetchJson<PublicConfig>(api + "/duplicate", "POST", { ...copy, revision: latest.revision });
    expect(saved.profile_scopes.claude.profiles[0].claude_primary_base_url).toBe("https://new.invalid");
  });

  it("keeps the winning reorder when two tabs submit the same revision", async () => {
    const { url } = await startApp();
    const profiles = url + "/api/config/profiles";
    for (const name of ["A", "B"]) await fetchJson(profiles, "POST", { name });
    const { body: initial } = await fetchJson<PublicConfig>(profiles, "POST", { name: "C" });
    const [a, b, c] = initial.profiles.map(profile => profile.id);
    const orders = [[b, a, c], [a, c, b]];
    const results = await Promise.all(orders.map(profile_ids => fetchJson<PublicConfig>(
      profiles + "/reorder", "POST", { profile_ids, revision: initial.revision }
    )));
    expect(results.map(result => result.response.status).sort()).toEqual([200, 409]);
    const { body: saved } = await fetchJson<PublicConfig>(url + "/api/config", "GET");
    const winner = results.findIndex(result => result.response.ok);
    expect(saved.profiles.map(profile => profile.id)).toEqual(orders[winner]);
    expect(saved.revision).toBe(results[winner].body.revision);
  });

  it("preserves an edited profile until deletion is confirmed against its new revision", async () => {
    const { url } = await startApp();
    const profiles = url + "/api/config/profiles";
    const { body: first } = await fetchJson<PublicConfig>(profiles, "POST", { scope: "codex", name: "Original" });
    const target = { scope: "codex", profile_id: first.profiles[0].id, revision: first.revision };
    const { body: latest } = await fetchJson<PublicConfig>(profiles, "PATCH", { ...target, name: "Updated" });
    expect((await fetchJson(profiles, "DELETE", target)).response.status).toBe(409);
    const { body: preserved } = await fetchJson<PublicConfig>(url + "/api/config", "GET");
    expect(preserved.profiles[0].name).toBe("Updated");
    expect(preserved.revision).toBe(latest.revision);
    const deleted = await fetchJson<PublicConfig>(profiles, "DELETE", { ...target, revision: latest.revision });
    expect(deleted.response.status).toBe(200);
    expect(deleted.body.profiles).toHaveLength(0);
  });

  it("saves and applies config profiles through the public API", async () => {
    const app = await startApp();

    const { response: saveResponse, body: savedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "POST",
      {
        name: "Profile API",
        config: {
          primary: {
            base_url: "http://127.0.0.1:56001/v1",
            api_key: "profile-api-primary-key"
          },
          compact: {
            base_url: "http://127.0.0.1:56002/v1",
            api_key: "profile-api-compact-key",
            upstream_mode: "split",
            model_mode: "custom",
            model_override: "profile-api-compact-model"
          },
          claude: {
            primary: {
              base_url: "http://127.0.0.1:56003",
              api_key: "profile-api-claude-primary-key"
            },
            compact: {
              base_url: "http://127.0.0.1:56004",
              api_key: "profile-api-claude-compact-key"
            }
          }
        }
      }
    );

    expect(saveResponse.status).toBe(200);
    expect(savedConfig.profiles).toHaveLength(1);
    expect(savedConfig.profiles[0]).toMatchObject({
      scope: "codex",
      name: "Profile API",
      primary_host: "127.0.0.1:56001",
      compact_host: "127.0.0.1:56002",
      claude_primary_host: null,
      claude_compact_host: null,
      compact_upstream_mode: "split",
      claude_compact_upstream_mode: null,
      stored_api_key_count: 2
    });
    expect(savedConfig.active_profile_id).toBeNull();
    expect(savedConfig.route_url_presets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "codex_primary", base_url: "http://127.0.0.1:56001/v1" }),
        expect.objectContaining({ kind: "codex_compact", base_url: "http://127.0.0.1:56002/v1" })
      ])
    );
    expect(JSON.stringify(savedConfig)).not.toContain("profile-api-primary-key");
    expect(JSON.stringify(savedConfig)).not.toContain("profile-api-claude-compact-key");

    const profileId = savedConfig.profiles[0].id;
    const { response: listResponse, body: listedProfiles } = await fetchJson<Pick<PublicConfig, "profiles" | "active_profile_id">>(
      `${app.url}/api/config/profiles`,
      "GET"
    );

    expect(listResponse.status).toBe(200);
    expect(listedProfiles.profiles).toHaveLength(1);
    expect(listedProfiles.profiles[0]).toMatchObject({
      id: profileId,
      name: "Profile API"
    });
    expect(listedProfiles.active_profile_id).toBeNull();
    expect(JSON.stringify(listedProfiles)).not.toContain("profile-api-primary-key");
    expect(JSON.stringify(listedProfiles)).not.toContain("profile-api-claude-compact-key");

    const { response: applyResponse, body: appliedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/apply`,
      "POST",
      { profile_id: profileId }
    );

    expect(applyResponse.status).toBe(200);
    expect(appliedConfig.active_profile_id).toBe(profileId);
    expect(appliedConfig.primary.base_url).toBe("http://127.0.0.1:56001/v1");
    expect(appliedConfig.compact.base_url).toBe("http://127.0.0.1:56002/v1");
    expect(appliedConfig.compact.model_override).toBe("profile-api-compact-model");
    expect(appliedConfig.claude.compact.base_url).toBe("https://api.anthropic.com");
    expect(JSON.stringify(appliedConfig)).not.toContain("profile-api-primary-key");

    const { response: claudeSaveResponse, body: claudeSavedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "POST",
      {
        scope: "claude",
        name: "Claude Profile API",
        config: {
          claude: {
            primary: { base_url: "http://127.0.0.1:56013" },
            compact: { base_url: "http://127.0.0.1:56014", upstream_mode: "split" }
          }
        }
      }
    );
    expect(claudeSaveResponse.status).toBe(200);
    const claudeProfileId = claudeSavedConfig.profile_scopes.claude.profiles[0].id;
    expect(claudeSavedConfig.profile_scopes.claude.profiles[0]).toMatchObject({
      scope: "claude",
      primary_host: null,
      compact_host: null,
      claude_primary_host: "127.0.0.1:56013",
      claude_compact_host: "127.0.0.1:56014",
      compact_upstream_mode: null,
      claude_compact_upstream_mode: "split"
    });

    const { response: claudeApplyResponse, body: claudeAppliedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/apply`,
      "POST",
      { scope: "claude", profile_id: claudeProfileId }
    );

    expect(claudeApplyResponse.status).toBe(200);
    expect(claudeAppliedConfig.primary.base_url).toBe("http://127.0.0.1:56001/v1");
    expect(claudeAppliedConfig.claude.primary.base_url).toBe("http://127.0.0.1:56013");
    expect(claudeAppliedConfig.claude.compact.base_url).toBe("http://127.0.0.1:56014");
    expect(claudeAppliedConfig.profile_scopes.codex.active_profile_id).toBe(profileId);
    expect(claudeAppliedConfig.profile_scopes.claude.active_profile_id).toBe(claudeProfileId);

    const { body: preview } = await fetchJson<{
      target_model: string;
      upstream_host: string;
    }>(
      `${app.url}/api/test-route`,
      "POST",
      {
        path: "/v1/responses/compact",
        body: { model: "gpt-5.5" }
      }
    );

    expect(preview.target_model).toBe("profile-api-compact-model");
    expect(preview.upstream_host).toBe("127.0.0.1:56002");

    const { response: activeCodexResaveResponse, body: activeCodexResavedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "POST",
      {
        scope: "codex",
        name: "Profile API",
        config: {
          primary: { base_url: "http://127.0.0.1:56018/v1" },
          compact: {
            model_mode: "custom",
            model_override: "profile-api-resaved-model"
          }
        }
      }
    );

    expect(activeCodexResaveResponse.status).toBe(200);
    expect(activeCodexResavedConfig.active_profile_id).toBe(profileId);
    expect(activeCodexResavedConfig.primary.base_url).toBe("http://127.0.0.1:56018/v1");
    expect(activeCodexResavedConfig.compact.model_override).toBe("profile-api-resaved-model");

    const { response: activeCodexUpdateResponse, body: activeCodexUpdatedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "PATCH",
      {
        scope: "codex",
        profile_id: profileId,
        config: {
          primary: { base_url: "http://127.0.0.1:56015/v1" },
          compact: { model_override: "profile-api-active-update-model" },
          claude: {
            primary: { base_url: "http://127.0.0.1:56998" }
          }
        }
      }
    );

    expect(activeCodexUpdateResponse.status).toBe(200);
    expect(activeCodexUpdatedConfig.primary.base_url).toBe("http://127.0.0.1:56015/v1");
    expect(activeCodexUpdatedConfig.compact.model_override).toBe("profile-api-active-update-model");
    expect(activeCodexUpdatedConfig.claude.primary.base_url).toBe("http://127.0.0.1:56013");

    const { response: activeClaudeUpdateResponse, body: activeClaudeUpdatedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "PATCH",
      {
        scope: "claude",
        profile_id: claudeProfileId,
        config: {
          claude: {
            primary: { base_url: "http://127.0.0.1:56016" },
            compact: { base_url: "http://127.0.0.1:56017", upstream_mode: "primary" }
          },
          primary: { base_url: "http://127.0.0.1:56999/v1" }
        }
      }
    );

    expect(activeClaudeUpdateResponse.status).toBe(200);
    expect(activeClaudeUpdatedConfig.primary.base_url).toBe("http://127.0.0.1:56015/v1");
    expect(activeClaudeUpdatedConfig.claude.primary.base_url).toBe("http://127.0.0.1:56016");
    expect(activeClaudeUpdatedConfig.claude.compact.base_url).toBe("http://127.0.0.1:56017");
    expect(activeClaudeUpdatedConfig.claude.compact.upstream_mode).toBe("primary");

    const { response: patchResponse, body: patchedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config`,
      "PATCH",
      {
        primary: {
          base_url: "http://127.0.0.1:56005/v1"
        }
      }
    );

    expect(patchResponse.status).toBe(200);
    expect(patchedConfig.active_profile_id).toBe(profileId);
    expect(patchedConfig.profile_scopes.codex.active_profile_id).toBe(profileId);
    expect(patchedConfig.profile_scopes.claude.active_profile_id).toBe(claudeProfileId);
    expect(patchedConfig.primary.base_url).toBe("http://127.0.0.1:56005/v1");
    expect(patchedConfig.profiles).toHaveLength(1);
    expect(patchedConfig.profiles[0]).toMatchObject({
      id: profileId,
      primary_host: "127.0.0.1:56005"
    });
    expect(JSON.stringify(patchedConfig)).not.toContain("profile-api-primary-key");

    const { response: updateResponse, body: updatedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "PATCH",
      {
        profile_id: profileId,
        name: "Profile API Updated",
        config: {
          compact: {
            model_override: "profile-api-updated-model"
          }
        }
      }
    );

    expect(updateResponse.status).toBe(200);
    expect(updatedConfig.profiles).toHaveLength(1);
    expect(updatedConfig.profiles[0]).toMatchObject({
      id: profileId,
      name: "Profile API Updated"
    });
    expect(JSON.stringify(updatedConfig)).not.toContain("profile-api-primary-key");

    const { response: duplicateResponse, body: duplicatedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/duplicate`,
      "POST",
      {
        profile_id: profileId,
        name: "Profile API Copy"
      }
    );
    const copiedProfile = duplicatedConfig.profiles.find((profile) => profile.name === "Profile API Copy");

    expect(duplicateResponse.status).toBe(200);
    expect(duplicatedConfig.profiles).toHaveLength(2);
    expect(copiedProfile?.id).toBeTruthy();
    expect(copiedProfile?.id).not.toBe(profileId);
    expect(JSON.stringify(duplicatedConfig)).not.toContain("profile-api-primary-key");

    const { response: deleteResponse, body: deletedConfig } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "DELETE",
      {
        profile_id: profileId
      }
    );

    expect(deleteResponse.status).toBe(200);
    expect(deletedConfig.profiles).toHaveLength(1);
    expect(deletedConfig.profiles[0].id).toBe(copiedProfile?.id);
    expect(deletedConfig.active_profile_id).toBeNull();
    expect(JSON.stringify(deletedConfig)).not.toContain("profile-api-primary-key");
  });

  it("copies a profile into the other scope through the public API", async () => {
    const app = await startApp();

    await fetchJson<PublicConfig>(`${app.url}/api/config/profiles`, "POST", {
      scope: "codex",
      name: "Relay",
      config: { primary: { base_url: "https://relay.example/v1", api_key: "relay-api-key" } }
    });
    const { body: saved } = await fetchJson<PublicConfig>(`${app.url}/api/config`, "GET");
    const sourceId = saved.profile_scopes.codex.profiles[0].id;

    const { response, body: copied } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/duplicate`,
      "POST",
      { scope: "codex", profile_id: sourceId, name: "Relay on Claude", target_scope: "claude" }
    );

    expect(response.status).toBe(200);
    expect(copied.profile_scopes.claude.profiles).toHaveLength(1);
    expect(copied.profile_scopes.claude.profiles[0]).toMatchObject({
      name: "Relay on Claude",
      claude_primary_base_url: "https://relay.example/v1",
      // The credential travels but is never echoed back; only its presence shows.
      stored_api_key_count: 1
    });
    expect(copied.profile_scopes.codex.profiles).toHaveLength(1);
    expect(copied.profile_scopes.claude.active_profile_id).toBeNull();
    expect(JSON.stringify(copied)).not.toContain("relay-api-key");

    const { response: rejected } = await fetchJson(
      `${app.url}/api/config/profiles/duplicate`,
      "POST",
      { scope: "codex", profile_id: sourceId, name: "Bad target", target_scope: "gemini" }
    );
    expect(rejected.status).toBe(400);
  });

  it("reorders scoped config profiles through the public API", async () => {
    const app = await startApp();

    async function saveProfile(name: string, baseUrl: string): Promise<string> {
      const { response, body } = await fetchJson<PublicConfig>(
        `${app.url}/api/config/profiles`,
        "POST",
        {
          scope: "codex",
          name,
          config: {
            primary: {
              base_url: `${baseUrl}/v1`,
              api_key: `${name.toLowerCase().replaceAll(" ", "-")}-secret`
            },
            compact: { base_url: `${baseUrl}/compact/v1` }
          }
        }
      );

      expect(response.status).toBe(200);
      return body.profile_scopes.codex.profiles.find((profile) => profile.name === name)?.id ?? "";
    }

    const firstId = await saveProfile("Profile First", "http://127.0.0.1:56101");
    const secondId = await saveProfile("Profile Second", "http://127.0.0.1:56102");
    const thirdId = await saveProfile("Profile Third", "http://127.0.0.1:56103");
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    expect(thirdId).toBeTruthy();

    const { body: claudeSaved } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles`,
      "POST",
      {
        scope: "claude",
        name: "Claude Scoped",
        config: {
          claude: {
            primary: { base_url: "http://127.0.0.1:56111", api_key: "claude-scoped-secret" },
            compact: { base_url: "http://127.0.0.1:56112" }
          }
        }
      }
    );
    const claudeId = claudeSaved.profile_scopes.claude.profiles[0].id;

    const { response: applyResponse } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/apply`,
      "POST",
      { scope: "codex", profile_id: secondId }
    );
    expect(applyResponse.status).toBe(200);

    const { response: reorderResponse, body: reordered } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/reorder`,
      "POST",
      {
        scope: "codex",
        profile_ids: [thirdId, firstId, secondId]
      }
    );

    expect(reorderResponse.status).toBe(200);
    expect(reordered.profile_scopes.codex.profiles.map((profile) => profile.id)).toEqual([
      thirdId,
      firstId,
      secondId
    ]);
    expect(reordered.profile_scopes.codex.active_profile_id).toBe(secondId);
    expect(reordered.profile_scopes.claude.profiles.map((profile) => profile.id)).toEqual([claudeId]);
    expect(JSON.stringify(reordered)).not.toContain("profile-first-secret");
    expect(JSON.stringify(reordered)).not.toContain("claude-scoped-secret");

    const { response: duplicateResponse } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/reorder`,
      "POST",
      {
        scope: "codex",
        profile_ids: [thirdId, thirdId, secondId]
      }
    );
    expect(duplicateResponse.status).toBe(400);

    const { response: crossScopeResponse } = await fetchJson<PublicConfig>(
      `${app.url}/api/config/profiles/reorder`,
      "POST",
      {
        scope: "codex",
        profile_ids: [thirdId, firstId, claudeId]
      }
    );
    expect(crossScopeResponse.status).toBe(400);
  });
});
