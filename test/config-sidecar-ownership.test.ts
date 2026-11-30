import path from "node:path";
import { readFile, stat, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { resolveConfigSidecarPath } from "../src/server/config-file-repository.js";
import { ClientIdentityStore } from "../src/server/client-identity-store.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { ConfigStore } from "../src/server/config.js";

it("uses actual config spelling for state and later writes while keeping truly distinct files isolated", async () => {
  const dir = await makeConfigDir();
  const canonical = path.join(dir, "Case.json"), alternative = path.join(dir, "cASE.JSON");
  await writeFile(canonical, "{}");
  try { await writeFile(alternative, "{}", {flag:"wx"}); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const same = (await stat(canonical)).ino === (await stat(alternative)).ino;
  for (const suffix of ["logs.sqlite", "oauth.json", "client-identity.json"] as const) {
    expect(resolveConfigSidecarPath(canonical, suffix) === resolveConfigSidecarPath(alternative, suffix)).toBe(same);
  }
  const original = new ClientIdentityStore({statePath:resolveConfigSidecarPath(canonical, "client-identity.json")});
  await original.update({enabled:false});
  original.close();
  const other = await ConfigStore.load(alternative);
  try { await other.patch({logging:{keep_recent:77}}); }
  finally { other.oauth.close(); }
  const restarted = new ClientIdentityStore({statePath:resolveConfigSidecarPath(alternative, "client-identity.json")});
  await restarted.load();
  expect(restarted.status().enabled).toBe(!same);
  restarted.close();
  expect(JSON.parse(await readFile(canonical, "utf8")).logging?.keep_recent).toBe(same ? 77 : undefined);
});

it.each(["studio", "q".repeat(247)])("isolates ordinary, alternative-extension and extensionless configuration state", async stem => {
  const dir = await makeConfigDir();
  const files = [".json", ".conf", ".ini", ""].map(ext => path.join(dir, stem + ext));
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    for (const suffix of ["logs.sqlite", "oauth.json", "client-identity.json"] as const) {
      const paths = files.map(file => resolveConfigSidecarPath(file, suffix));
      expect(new Set(paths).size).toBe(files.length);
      for (const file of paths) expect(Buffer.byteLength(path.basename(file))).toBeLessThanOrEqual(255);
    }
    const canonical = resolveConfigSidecarPath(files[0], "client-identity.json");
    const original = new ClientIdentityStore({ statePath: canonical });
    await original.update({ enabled: false });
    original.close();
    const second = new ClientIdentityStore({ statePath: resolveConfigSidecarPath(files[1], "client-identity.json") });
    await second.load();
    expect(second.status().enabled).toBe(true);
    second.close();
    expect(JSON.parse(await readFile(canonical, "utf8")).enabled).toBe(false);
  } finally { warning.mockRestore(); }
});

it("reports an unowned legacy sidecar and leaves it intact; an existing qualified state wins", async () => {
  const dir = await makeConfigDir(), config = path.join(dir, "studio.conf");
  const legacy = path.join(dir, "studio-client-identity.json");
  await writeFile(legacy, JSON.stringify({enabled:false}));
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    const isolated = resolveConfigSidecarPath(config, "client-identity.json");
    expect(isolated).not.toBe(legacy);
    expect(warning.mock.calls[0]?.[0]).toEqual(expect.stringContaining(legacy));
    expect(warning.mock.calls[0]?.[0]).toEqual(expect.stringContaining(isolated));
    expect(await readFile(legacy, "utf8")).toBe('{"enabled":false}');
    await writeFile(isolated, JSON.stringify({enabled:true}));
    warning.mockClear();
    expect(resolveConfigSidecarPath(config, "client-identity.json")).toBe(isolated);
    expect(warning).not.toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});
