import { writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { CodexVersionMonitor } from "../src/server/codex-version.js";
import { ConfigStore } from "../src/server/config.js";
import { ClientIdentityStore } from "../src/server/client-identity-store.js";
import { createCompactGateServer, createRequestLogger } from "../src/server/http.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { listen } from "./helpers/server-test-lifecycle.js";

it.skipIf(process.platform === "win32").each(["close", "timeout", "exited-wrapper", "shutdown"])("settles %s when a CLI wrapper has spawned its executable", async action => {
  const dir = await makeConfigDir();
  const command = path.join(dir, "synthetic-codex");
  const ready = path.join(dir, "ready");
  const executable = `
    require('node:fs').writeFileSync(${JSON.stringify(ready)}, String(process.pid));
    setTimeout(() => process.exit(0), 3000);
  `;
  await writeFile(command, `#!${process.execPath}
const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(executable)}], { stdio: 'inherit' });
child.once('exit', code => process.exit(code));
${action === "exited-wrapper" ? "child.unref(); process.exit(0);" : ""}
`, { mode: 0o700 });
  const monitor = new CodexVersionMonitor({ command, probeTimeoutMs: action === "timeout" ? 1000 : 5000 });
  const config = action === "shutdown" ? await ConfigStore.load(path.join(dir, "config.json")) : null;
  const logger = config ? createRequestLogger(config) : null;
  const server = config && logger ? await createCompactGateServer(config, logger, undefined, undefined, undefined, monitor,
    new ClientIdentityStore({ statePath: path.join(dir, "identity.json"), fetchLatestVersion: async () => null })) : null;
  const closedLogger = logger ? vi.spyOn(logger, "close") : null;
  if (server) await listen(server);
  let refreshed = false;
  const refresh = monitor.refreshLocalVersion().then(() => { refreshed = true; });
  let closing: Promise<void> | undefined;
  let executablePid: number | undefined;
  try {
    await vi.waitFor(async () => {
      executablePid = Number(await readFile(ready, "utf8"));
      expect(executablePid).toBeGreaterThan(0);
    }, { timeout: 2000 });
    let closed = false;
    if (action !== "timeout") closing = (server ? server.shutdown() : monitor.close()).then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, action === "timeout" ? 1300 : 400));
    expect(action === "timeout" ? refreshed : closed,
      "Cancelling the wrapper must not keep waiting for its inherited output pipes").toBe(true);
    await expect.poll(() => {
      try { process.kill(executablePid!, 0); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
    }).toBe(true);
    if (server) {
      expect(server.listening).toBe(false);
      expect(closedLogger).toHaveBeenCalledOnce();
    }
  } finally {
    if (executablePid) try { process.kill(executablePid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    await (closing ?? monitor.close());
    await refresh;
    await server?.shutdown();
    closedLogger?.mockRestore();
  }
});

it.skipIf(process.platform === "win32").each(["stdout", "stderr"])("bounds version output on %s", async stream => {
  const command = path.join(await makeConfigDir(), "synthetic-codex");
  await writeFile(command, `#!${process.execPath}
process.${stream}.write('codex-cli 0.144.6\\n' + 'x'.repeat(2 * 1024 * 1024));
`, { mode: 0o700 });
  const monitor = new CodexVersionMonitor({ command });
  try {
    await monitor.refreshLocalVersion();
    expect(monitor.snapshot()).toMatchObject({ local_source: "unavailable", local_client: null });
  } finally { await monitor.close(); }
});
