import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

/**
 * A Studio tab holds the config snapshot it loaded. If another tab applies a
 * different profile in the meantime, the first tab's save still carries the old
 * base_url while omitting the (blank) api_key field, so the merge pairs one
 * provider's URL with another provider's stored key.
 */
describe("stale config patches", () => {
  it("rejects a patch built against a superseded config revision", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));

    const dev = await store.saveProfile("codex", "Dev", {
      primary: { base_url: "https://dev.example/v1", api_key: "sk-dev" }
    });
    const devId = dev.profile_scopes?.codex?.profiles?.[0]?.id ?? "";
    const prod = await store.saveProfile("codex", "Prod", {
      primary: { base_url: "https://prod.example/v1", api_key: "sk-prod" }
    });
    const prodId = prod.profile_scopes?.codex?.profiles?.find((p) => p.name === "Prod")?.id ?? "";
    expect(devId && prodId).toBeTruthy();

    // Tab A loads the config while Dev is active.
    await store.applyProfile("codex", devId);
    const staleRevision = store.toPublicConfig().revision;

    // Tab B switches to Prod.
    await store.applyProfile("codex", prodId);
    expect(store.get().primary.api_key).toBe("sk-prod");

    // Tab A saves an unrelated edit. Its payload still carries Dev's base_url
    // and omits api_key, exactly as formToPatch builds it for a blank key field.
    await expect(store.patch({
      revision: staleRevision,
      primary: { base_url: "https://dev.example/v1" },
      logging: { keep_recent: 300 }
    })).rejects.toThrow(/superseded|revision/i);

    // Neither the runtime nor the stored Prod profile may be corrupted.
    const after = store.get();
    expect(after.primary.base_url).toBe("https://prod.example/v1");
    expect(after.primary.api_key).toBe("sk-prod");
    const storedProd = after.profile_scopes?.codex?.profiles?.find((p) => p.id === prodId);
    expect(storedProd?.config).toMatchObject({
      primary: { base_url: "https://prod.example/v1" }
    });
  });

  it("accepts a public snapshot with absent pools without clearing another route's pool", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const pool = [{ id: "a", label: "local", api_key: "synthetic", enabled: true }];
    await store.patch({ primary: { api_keys: pool } });
    const snapshot = store.toPublicConfig();
    expect(snapshot.compact.api_keys).toBeNull();
    const next = await store.patch({ ...snapshot, logging: { ...snapshot.logging, keep_recent: 123 } });
    expect(next.logging.keep_recent).toBe(123);
    expect(next.primary.api_keys?.[0].api_key).toBe("synthetic");
    await expect(store.patch({ primary: { api_keys: null } })).rejects.toThrow("must be an array");
    expect((await store.patch({ primary: { api_keys: [] } })).primary.api_keys).toBeUndefined();
  });

  it("accepts a patch that carries the current revision", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));

    const revision = store.toPublicConfig().revision;
    const next = await store.patch({ revision, logging: { keep_recent: 321 } });

    expect(next.logging.keep_recent).toBe(321);
    expect(store.toPublicConfig().revision).not.toBe(revision);
  });

  it("accepts a patch with no revision so existing clients keep working", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));

    const next = await store.patch({ logging: { keep_recent: 250 } });
    expect(next.logging.keep_recent).toBe(250);
  });

  it("guards the profile writes that carry a form draft", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));

    const saved = await store.saveProfile("codex", "Dev", {
      primary: { base_url: "https://dev.example/v1", api_key: "sk-dev" }
    });
    const devId = saved.profile_scopes?.codex?.profiles?.[0]?.id ?? "";
    const staleRevision = store.toPublicConfig().revision;

    // Another tab lands a change, so the pinned revision is now superseded.
    await store.patch({ logging: { keep_recent: 400 } });

    await expect(store.saveProfile("codex", "Prod", {
      primary: { base_url: "https://prod.example/v1" }
    }, staleRevision)).rejects.toThrow(/superseded|revision/i);
    await expect(store.updateProfile("codex", devId, "Dev", {
      primary: { base_url: "https://moved.example/v1" }
    }, staleRevision)).rejects.toThrow(/superseded|revision/i);

    // The stored profile is untouched, and the current revision still works.
    const current = store.toPublicConfig().revision;
    const after = await store.updateProfile("codex", devId, "Dev", {
      primary: { base_url: "https://moved.example/v1" }
    }, current);
    expect(
      after.profile_scopes?.codex?.profiles?.find((p) => p.id === devId)?.config
    ).toMatchObject({ primary: { base_url: "https://moved.example/v1" } });
  });
});
