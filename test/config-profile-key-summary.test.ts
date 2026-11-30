import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { profileSummary } from "../src/ui/config/profile-utils.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

it.each(["codex", "claude"] as const)("reports stored pool keys in %s profile cards, including inactive entries", async scope => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "summary.json"));
  const pool = [
    {id:"one", label:"one", api_key:"synthetic-one", enabled:true},
    {id:"two", label:"two", api_key:"synthetic-two", enabled:false}
  ];
  const routes = { primary:{api_keys:pool}, compact:{api_key:"synthetic-compact"} };
  try {
    await store.saveProfile(scope, "Stored", scope === "codex" ? routes : {claude:routes});
    await store.saveProfile(scope, "Empty", {});
    const [stored, empty] = store.toPublicConfig().profile_scopes![scope].profiles;
    expect(stored.stored_api_key_count).toBe(3);
    expect(profileSummary(stored)).toContain("含 3 个直填密钥");
    expect(profileSummary(empty)).toContain("无直填密钥");
    expect(JSON.stringify(stored)).not.toContain("synthetic-");
  } finally { store.oauth.close(); }
});
