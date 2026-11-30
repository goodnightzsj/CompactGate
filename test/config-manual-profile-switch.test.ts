import { afterEach, describe, expect, it, vi } from "vitest";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import * as repository from "../src/server/config-file-repository.js";
import { injectFileCommitFault } from "./helpers/file-commit-fault.js";
import { fetchJson, postJson, startApp, startJsonUpstream } from "./helpers/server-test-utils.js";
import { saveCodexProfile } from "./server-openai-failover-helpers.js";

afterEach(() => vi.restoreAllMocks());

describe("operator switching boundaries", () => {
  it.each(["apply", "patch", "import", "restore"].flatMap(method =>
    (["none", "file-sync", "directory-sync"] as const).map(fault => ({ method, fault }))
  ))("moves an existing session only after a committed $method (fault: $fault)", async ({ method, fault }) => {
    const a = await startJsonUpstream({ route: "a" });
    const b = await startJsonUpstream({ route: "b" });
    const app = await startApp(a.url, a.url);
    const aId = await saveCodexProfile(app.url, a.url, "synthetic-a", a.url);
    const bId = await saveCodexProfile(app.url, b.url, "synthetic-b", b.url);
    await postJson(app.url, "/api/config/profiles/apply", { scope: "codex", profile_id: bId });
    const savedB = app.config.get();
    await postJson(app.url, "/api/config/profiles/apply", { scope: "codex", profile_id: aId });
    const backupB = (await app.config.listBackups())[0].id;
    const body = { model: "synthetic-model", input: "synthetic input" };
    const headers = { "x-compactgate-session": "synthetic-session" };
    const initial = await postJson(app.url, "/v1/responses", body, headers);
    expect(await initial.json()).toMatchObject({ route: "a" });
    if (fault !== "none") injectFileCommitFault(app.config.getConfigPath(), fault);
    const switched = method === "apply"
      ? await postJson(app.url, "/api/config/profiles/apply", { scope: "codex", profile_id: bId })
      : method === "import" ? await postJson(app.url, "/api/config/import", savedB)
      : method === "restore" ? await postJson(app.url, "/api/config/backups/restore", { backup_id: backupB, confirm: true })
      : (await fetchJson(app.url + "/api/config", "PATCH", { profile_scopes: { codex: { active_profile_id: bId } } })).response;
    expect(switched.status).toBe(fault === "none" ? 200 : 500);
    if (method !== "patch") await switched.text();
    const selectedId = fault === "file-sync" ? aId : bId;
    expect(app.config.get().profile_scopes?.codex?.active_profile_id).toBe(selectedId);
    const next = await postJson(app.url, "/v1/responses", body, headers);
    const response = await next.json();
    expect({ response, active: app.config.get().profile_scopes?.codex?.active_profile_id }).toEqual({
      response: { route: fault === "file-sync" ? "a" : "b" }, active: selectedId
    });
  });

  it.each(["patch", "import", "restore"])("keeps session affinity when %s preserves the active profile", async method => {
    const a = await startJsonUpstream({ route: "a" });
    const b = await startJsonUpstream({ route: "b" });
    const app = await startApp(a.url, a.url);
    const aId = await saveCodexProfile(app.url, a.url, "synthetic-a", a.url);
    const bId = await saveCodexProfile(app.url, b.url, "synthetic-b", b.url);
    await postJson(app.url, "/api/config/profiles/apply", { scope: "codex", profile_id: aId });
    const body = { model: "synthetic", input: "synthetic" };
    const headers = { "x-compactgate-session": "pinned-a" };
    expect(await (await postJson(app.url, "/v1/responses", body, headers)).json()).toEqual({ route: "a" });
    await app.config.applyProfile("codex", bId);
    await app.config.patch({ logging: { keep_recent: 21 } });
    const backup = (await app.config.listBackups())[0].id;
    const force = vi.spyOn(PrimaryFailoverState.prototype, "forceNextProfileSelection");
    const response = method === "patch" ? (await fetchJson(app.url + "/api/config", "PATCH", { logging: { keep_recent: 22 } })).response
      : method === "import" ? await postJson(app.url, "/api/config/import", app.config.get())
      : await postJson(app.url, "/api/config/backups/restore", { backup_id: backup, confirm: true });
    expect(response.status).toBe(200);
    if (method !== "patch") await response.text();
    expect(force).not.toHaveBeenCalled();
    expect(await (await postJson(app.url, "/v1/responses", body, headers)).json()).toEqual({ route: "a" });
  });

  it("does not mistake a queued automatic switch for a manual logging edit", async () => {
    const app = await startApp();
    const profile = (await app.config.saveProfile("codex", "synthetic", {})).profile_scopes!.codex!.profiles![0];
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const write = repository.writeConfigFile;
    vi.spyOn(repository, "writeConfigFile").mockImplementationOnce(async (...args) => {
      entered(); await gate; return write(...args);
    });
    const automatic = app.config.applyProfile("codex", profile.id);
    await started;
    const patch = vi.spyOn(app.config, "patch");
    const force = vi.spyOn(PrimaryFailoverState.prototype, "forceNextProfileSelection");
    const manual = fetchJson(app.url + "/api/config", "PATCH", { logging: { keep_recent: 25 } });
    try { await vi.waitFor(() => expect(patch).toHaveBeenCalledOnce()); }
    finally { release(); }
    await automatic;
    expect((await manual).response.status).toBe(200);
    expect(force).not.toHaveBeenCalled();
    expect(app.config.get().profile_scopes!.codex!.active_profile_id).toBe(profile.id);
  });
});
