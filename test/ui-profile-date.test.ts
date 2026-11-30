import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { PublicConfig } from "../src/shared/types.js";
import { ProfileScopeCard } from "../src/ui/config/ProfileScopeCard.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";

it.each((["codex", "claude"] as const).flatMap(scope =>
  [undefined, "2026-11-29T00:00:00.000Z", "", "not-a-date"].map(updated_at => ({ scope, updated_at }))))(
  "an accepted $scope import with updated_at=$updated_at remains renderable", async ({ scope, updated_at }) => {
    const app = await startApp();
    const response = await fetchJson<PublicConfig>(app.url + "/api/config/import", "POST", {
      profile_scopes: { [scope]: { profiles: [{ id: "synthetic-profile", name: "Synthetic profile",
        updated_at, config: {} }], active_profile_id: null } }
    });
    expect(response.response.status).toBe(200);
    const publicConfig = (await fetchJson<PublicConfig>(app.url + "/api/config", "GET")).body;
    expect(publicConfig.profile_scopes[scope].profiles).toHaveLength(1);
    expect(() => renderToStaticMarkup(createElement(ProfileScopeCard, {
      scope, config: publicConfig, title: "Synthetic", description: "", emptyTitle: "", emptyDescription: "",
      profileName: "", createMode: false, onCreateModeChange() {}, selectedProfileId: "synthetic-profile",
      profileState: "idle", profileError: null, onProfileNameChange() {}, onSelectedProfileChange() {},
      onSaveProfile() {}, onApplyProfile() {}, onUpdateProfile: async () => true, onReorderProfiles() {},
      onDuplicateProfile() {}, onCreateProfileForOtherScope() {}, onDeleteProfile() {}
    }))).not.toThrow();
  }
);
