import { spawn } from "node:child_process";
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { ClientIdentityStore, resolveClientIdentityStatePath } from "../src/server/client-identity-store.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { close, listen } from "./helpers/server-test-lifecycle.js";

it.skipIf(process.platform === "win32").each([false, true])("cleans the detached probe before exit, bind fails=%s", async bindFailure => {
  const dir = await makeConfigDir();
  const commands = path.join(dir, "commands");
  const ready = path.join(dir, "probe-pid");
  await mkdir(commands);
  await writeFile(path.join(commands, "codex"), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid));
setTimeout(() => process.exit(0), 6000);
`, { mode: 0o700 });
  // Hold the error diagnostic until the synthetic probe is alive, avoiding a spawn/kill race in the assertion.
  await writeFile(path.join(commands, "lsof"), `#!${process.execPath}
const deadline = Date.now() + 2000;
while (!require('node:fs').existsSync(${JSON.stringify(ready)}) && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
`, { mode: 0o700 });
  const occupied = http.createServer();
  await listen(occupied);
  const address = occupied.address();
  if (!address || typeof address === "string") throw new Error("Expected synthetic TCP listener");
  const configPath = path.join(dir, "config.json");
  const config = await ConfigStore.load(configPath);
  await config.patch({ listen: `127.0.0.1:${address.port}`, logging: { capture_dir: path.join(dir, "captures") } });
  const identity = new ClientIdentityStore({ statePath: resolveClientIdentityStatePath(configPath), fetchLatestVersion: async () => null });
  await identity.update({ enabled: false, codex: { version_tracked_user_agent: "synthetic/0.0.0" },
    claude: { version_tracked_user_agent: "synthetic/0.0.0" } });
  identity.close();
  await identity.flush();
  if (!bindFailure) await close(occupied);
  const child = spawn(process.execPath, ["--import", "tsx", "src/server/main.ts"], {
    cwd: process.cwd(), env: { PATH: commands, TMPDIR: dir, COMPACTGATE_CONFIG: configPath },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  child.stdout.on("data", chunk => { stdout += chunk.toString(); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  });
  let probePid: number | undefined;
  try {
    await vi.waitFor(async () => {
      probePid = Number(await readFile(ready, "utf8"));
      expect(probePid).toBeGreaterThan(0);
    }, { timeout: 10_000 });
    if (!bindFailure) {
      await vi.waitFor(() => expect(stdout).toContain("CompactGate listening"), { timeout: 10_000 });
      child.kill("SIGTERM");
    }
    expect(await exited, stderr).toBe(bindFailure ? 1 : 0);
    if (bindFailure) expect(stderr).toContain("already in use");
    expect(stderr).not.toContain("failed to shut down cleanly");
    expect(() => process.kill(probePid!, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    if (probePid) try { process.kill(probePid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    if (occupied.listening) await close(occupied);
    config.oauth.close();
    await config.oauth.flush();
  }
}, 20_000);
