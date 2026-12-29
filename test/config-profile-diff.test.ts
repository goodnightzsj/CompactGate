import { describe, expect, it } from "vitest";
import type { ConfigProfileDiff } from "../src/shared/types.js";
import { startApp } from "./helpers/server-test-utils.js";

describe("config profile diff", () => {
  it("diffs applying a profile against the saved runtime without secrets or writes", async () => {
    const app = await startApp();
    await app.config.saveProfile("codex", "Alpha", {
      primary: {
        base_url: "https://alpha.synthetic.invalid/v1",
        model_override: "alpha-model",
        api_key: "alpha-secret-key-value"
      }
    });
    const profile = app.config.toPublicConfig().profile_scopes.codex.profiles[0];
    await app.config.patch({
      primary: {
        base_url: "https://current.synthetic.invalid/v1",
        model_override: "current-model",
        api_key: "current-secret-key-value"
      }
    });
    const before = app.config.toPublicConfig();
    const backupsBefore = await app.config.listBackups();

    const response = await fetch(
      `${app.url}/api/config/profiles/diff?scope=codex&profile_id=${encodeURIComponent(profile.id)}`
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("alpha-secret-key-value");
    expect(text).not.toContain("current-secret-key-value");
    const diff = JSON.parse(text) as ConfigProfileDiff;
    expect(diff).toMatchObject({ scope: "codex", profile_id: profile.id, profile_name: "Alpha", truncated: false });
    const byPath = Object.fromEntries(diff.changes.map((change) => [change.path, change]));
    expect(byPath["primary.base_url"]).toMatchObject({
      current: "https://current.synthetic.invalid/v1",
      backup: "https://alpha.synthetic.invalid/v1"
    });
    expect(byPath["primary.model_override"]).toMatchObject({
      current: "current-model",
      backup: "alpha-model"
    });
    expect(byPath["profile_scopes.codex.active_profile_id"]).toMatchObject({
      current: "独立运行配置",
      backup: "Alpha"
    });

    const after = app.config.toPublicConfig();
    expect(after.revision).toBe(before.revision);
    expect(after.primary.model_override).toBe("current-model");
    expect(after.profile_scopes.codex.active_profile_id).toBeNull();
    expect(await app.config.listBackups()).toHaveLength(backupsBefore.length);

    await app.config.applyProfile("codex", profile.id);
    const applied = await fetch(
      `${app.url}/api/config/profiles/diff?scope=codex&profile_id=${encodeURIComponent(profile.id)}`
    );
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ changes: [], truncated: false });
  });

  it("rejects missing ids, invalid scopes and unknown profiles", async () => {
    const app = await startApp();
    const missing = await fetch(`${app.url}/api/config/profiles/diff?scope=codex`);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "config profile diff requires a profile id." });

    const invalidScope = await fetch(`${app.url}/api/config/profiles/diff?scope=other&profile_id=x`);
    expect(invalidScope.status).toBe(400);
    expect(await invalidScope.json()).toMatchObject({ error: "config profile scope must be codex or claude." });

    const emptyBase = await fetch(`${app.url}/api/config/profiles/diff?scope=codex&profile_id=x&base_profile_id=`);
    expect(emptyBase.status).toBe(400);
    expect(await emptyBase.json()).toMatchObject({ error: "config profile diff base profile id must not be empty." });

    const unknown = await fetch(`${app.url}/api/config/profiles/diff?scope=codex&profile_id=missing`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "Profile not found." });
  });

  it("compares two saved profiles without applying either", async () => {
    const app = await startApp();
    await app.config.saveProfile("codex", "Alpha", {
      primary: {
        base_url: "https://alpha.synthetic.invalid/v1",
        model_override: "alpha-model",
        api_key: "alpha-secret-key-value"
      }
    });
    await app.config.saveProfile("codex", "Beta", {
      primary: {
        base_url: "https://beta.synthetic.invalid/v1",
        model_override: "beta-model",
        api_key: "beta-secret-key-value"
      }
    });
    const profiles = app.config.toPublicConfig().profile_scopes.codex.profiles;
    const alpha = profiles.find((profile) => profile.name === "Alpha")!;
    const beta = profiles.find((profile) => profile.name === "Beta")!;
    const before = app.config.toPublicConfig();

    const response = await fetch(
      `${app.url}/api/config/profiles/diff?scope=codex&profile_id=${encodeURIComponent(beta.id)}&base_profile_id=${encodeURIComponent(alpha.id)}`
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("alpha-secret-key-value");
    expect(text).not.toContain("beta-secret-key-value");
    const diff = JSON.parse(text) as ConfigProfileDiff;
    expect(diff).toMatchObject({
      scope: "codex",
      profile_id: beta.id,
      profile_name: "Beta",
      base_profile_id: alpha.id,
      base_profile_name: "Alpha",
      truncated: false
    });
    const byPath = Object.fromEntries(diff.changes.map((change) => [change.path, change]));
    expect(byPath["primary.base_url"]).toMatchObject({
      current: "https://alpha.synthetic.invalid/v1",
      backup: "https://beta.synthetic.invalid/v1"
    });
    expect(byPath["primary.model_override"]).toMatchObject({
      current: "alpha-model",
      backup: "beta-model"
    });
    expect(byPath["profile_scopes.codex.active_profile_id"]).toMatchObject({
      current: "Alpha",
      backup: "Beta"
    });

    const after = app.config.toPublicConfig();
    expect(after.revision).toBe(before.revision);
    expect(after.profile_scopes.codex.active_profile_id).toBeNull();
    expect(after.primary.model_override).not.toBe("beta-model");

    const same = await fetch(
      `${app.url}/api/config/profiles/diff?scope=codex&profile_id=${encodeURIComponent(beta.id)}&base_profile_id=${encodeURIComponent(beta.id)}`
    );
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({
      changes: [],
      truncated: false,
      base_profile_id: beta.id,
      base_profile_name: "Beta"
    });

    const unknownBase = await fetch(
      `${app.url}/api/config/profiles/diff?scope=codex&profile_id=${encodeURIComponent(alpha.id)}&base_profile_id=missing`
    );
    expect(unknownBase.status).toBe(404);
    expect(await unknownBase.json()).toMatchObject({ error: "Profile not found." });
  });
});
