import { describe, expect, it } from "vitest";
import type { ConfigDraftDiff } from "../src/shared/types.js";
import { startApp } from "./helpers/server-test-utils.js";

describe("config draft diff", () => {
  it("diffs a draft patch against the saved config without secrets or writes", async () => {
    const app = await startApp();
    await app.config.patch({
      primary: {
        base_url: "https://saved.synthetic.invalid/v1",
        model_override: "saved-model",
        api_key: "saved-secret-key-value"
      },
      logging: { keep_recent: 25 }
    });
    const before = app.config.toPublicConfig();
    const backupsBefore = await app.config.listBackups();

    const response = await fetch(
      `${app.url}/api/config/diff?revision=${encodeURIComponent(before.revision)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          listen: "127.0.0.1:7999",
          primary: { model_override: "draft-model", api_key: "draft-secret-key-value" },
          logging: { keep_recent: 33 }
        })
      }
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("saved-secret-key-value");
    expect(text).not.toContain("draft-secret-key-value");
    const diff = JSON.parse(text) as ConfigDraftDiff;
    expect(diff.truncated).toBe(false);
    const byPath = Object.fromEntries(diff.changes.map((change) => [change.path, change]));
    expect(byPath["primary.model_override"]).toMatchObject({
      current: "saved-model",
      backup: "draft-model"
    });
    expect(byPath["logging.keep_recent"]).toMatchObject({
      current: "25",
      backup: "33"
    });
    expect(byPath["listen"]).toMatchObject({
      current: before.listen,
      backup: "127.0.0.1:7999"
    });

    const after = app.config.toPublicConfig();
    expect(after.revision).toBe(before.revision);
    expect(after.primary.model_override).toBe("saved-model");
    expect(after.logging.keep_recent).toBe(25);
    expect(await app.config.listBackups()).toHaveLength(backupsBefore.length);
  });

  it("reports no changes, rejects missing/stale revisions and invalid drafts", async () => {
    const app = await startApp();
    const revision = app.config.toPublicConfig().revision;
    const unchanged = await fetch(`${app.url}/api/config/diff?revision=${encodeURIComponent(revision)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({ changes: [], truncated: false });

    const missing = await fetch(`${app.url}/api/config/diff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "Draft diff requires the saved config revision." });

    const stale = await fetch(`${app.url}/api/config/diff?revision=stale`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    expect(stale.status).toBe(409);

    const invalid = await fetch(`${app.url}/api/config/diff?revision=${encodeURIComponent(revision)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([])
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "Config patch must be a JSON object." });
  });
});
