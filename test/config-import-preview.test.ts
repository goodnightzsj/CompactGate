import { describe, expect, it } from "vitest";
import type { ConfigImportPreview } from "../src/shared/types.js";
import { startApp } from "./helpers/server-test-utils.js";

describe("config import preview", () => {
  it("diffs an imported config against the saved config without secrets or writes", async () => {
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

    const response = await fetch(`${app.url}/api/config/import/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        primary: {
          base_url: "https://imported.synthetic.invalid/v1",
          model_override: "imported-model",
          api_key: "imported-secret-key-value"
        },
        logging: { keep_recent: 42 }
      })
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("saved-secret-key-value");
    expect(text).not.toContain("imported-secret-key-value");
    const preview = JSON.parse(text) as ConfigImportPreview;
    expect(preview.truncated).toBe(false);
    const byPath = Object.fromEntries(preview.changes.map((change) => [change.path, change]));
    expect(byPath["primary.base_url"]).toMatchObject({
      current: "https://saved.synthetic.invalid/v1",
      backup: "https://imported.synthetic.invalid/v1"
    });
    expect(byPath["primary.model_override"]).toMatchObject({
      current: "saved-model",
      backup: "imported-model"
    });
    expect(byPath["logging.keep_recent"]).toMatchObject({
      current: "25",
      backup: "42"
    });

    const after = app.config.toPublicConfig();
    expect(after.revision).toBe(before.revision);
    expect(after.primary.model_override).toBe("saved-model");
    expect(after.logging.keep_recent).toBe(25);
    expect(await app.config.listBackups()).toHaveLength(backupsBefore.length);
  });

  it("reports no changes for an import matching the saved config and rejects malformed imports", async () => {
    const app = await startApp();
    const current = app.config.toPublicConfig();
    const response = await fetch(`${app.url}/api/config/import/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(app.config.get())
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ changes: [], truncated: false });
    expect(app.config.toPublicConfig().revision).toBe(current.revision);

    const malformed = await fetch(`${app.url}/api/config/import/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ route_url_presets: "bad" })
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "route_url_presets must be an array." });

    const notObject = await fetch(`${app.url}/api/config/import/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(["bad"])
    });
    expect(notObject.status).toBe(400);
    expect(await notObject.json()).toMatchObject({ error: "Imported config must be a JSON object." });
  });
});
