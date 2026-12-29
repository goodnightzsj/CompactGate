import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ConfigBackupDiff } from "../src/shared/types.js";
import { startApp } from "./helpers/server-test-utils.js";

describe("config backup diff", () => {
  it("lists changed public fields between the saved config and a backup without exposing secrets", async () => {
    const app = await startApp();
    await app.config.patch({
      primary: {
        base_url: "https://saved.synthetic.invalid/v1",
        model_override: "saved-model",
        api_key: "synthetic-secret-key-value",
        extra_headers: { "x-synthetic": "synthetic-secret-header-value" }
      }
    });
    const backups = await app.config.listBackups();
    expect(backups).toHaveLength(1);

    const response = await fetch(
      `${app.url}/api/config/backups/diff?backup_id=${encodeURIComponent(backups[0].id)}`
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("synthetic-secret-key-value");
    expect(text).not.toContain("synthetic-secret-header-value");
    const diff = JSON.parse(text) as ConfigBackupDiff;
    expect(diff.backup_id).toBe(backups[0].id);
    expect(diff.truncated).toBe(false);
    const byPath = Object.fromEntries(diff.changes.map((change) => [change.path, change]));
    expect(byPath["primary.base_url"]).toMatchObject({
      current: "https://saved.synthetic.invalid/v1",
      backup: "http://127.0.0.1:1/v1"
    });
    expect(byPath["primary.model_override"]).toMatchObject({
      current: "saved-model",
      backup: "未设置"
    });
    expect(byPath["primary.stored_api_key"].current).toContain("已配置（尾号");
    expect(byPath["primary.stored_api_key"].backup).toBe("未配置");
    expect(byPath["primary.extra_headers"]).toMatchObject({
      current: "x-synthetic",
      backup: "无"
    });
    expect(byPath["primary.base_url"].label).toContain("Codex 主路由");
  });

  it("reports no changes when the backup matches the saved config", async () => {
    const app = await startApp();
    await app.config.patch({});
    const backups = await app.config.listBackups();
    expect(backups).toHaveLength(1);
    const response = await fetch(
      `${app.url}/api/config/backups/diff?backup_id=${encodeURIComponent(backups[0].id)}`
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ backup_id: backups[0].id, changes: [], truncated: false });
  });

  it("rejects invalid, missing and malformed backups", async () => {
    const app = await startApp();
    const missingId = await fetch(`${app.url}/api/config/backups/diff`);
    expect(missingId.status).toBe(400);
    expect(await missingId.json()).toMatchObject({ error: "Invalid config backup id." });

    const unknownId = await fetch(
      `${app.url}/api/config/backups/diff?backup_id=${encodeURIComponent("compactgate.json.backup.1798461412133.123e4567-e89b-12d3-a456-426614174000.json")}`
    );
    expect(unknownId.status).toBe(400);
    expect(await unknownId.json()).toMatchObject({ error: "Config backup was not found." });

    const malformedId = "compactgate.json.backup.1798461412133.223e4567-e89b-12d3-a456-426614174000.json";
    await fs.writeFile(path.join(app.dir, malformedId), "{not json");
    const malformed = await fetch(
      `${app.url}/api/config/backups/diff?backup_id=${encodeURIComponent(malformedId)}`
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "Config backup must contain valid JSON." });
  });
});
