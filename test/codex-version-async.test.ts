import { chmod, copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodexVersionMonitor } from "../src/server/codex-version.js";
import { ConfigStore } from "../src/server/config.js";
import { ClientIdentityStore } from "../src/server/client-identity-store.js";
import { createCompactGateServer } from "../src/server/http.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { listen } from "./helpers/server-test-lifecycle.js";

const monitors: CodexVersionMonitor[] = [];
afterEach(async () => {
  await Promise.all(monitors.splice(0).map(monitor => monitor.close()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function slowCommand() {
  const command = path.join(await makeConfigDir(), "synthetic-codex");
  await copyFile(path.resolve("test/fixtures/slow-version-probe.cjs"), command);
  await chmod(command, 0o700);
  return command;
}

it.each([false, true])("serves HTTP while the real CLI child is waiting (shutdown during probe=%s)", async shutdown => {
  const dir = await makeConfigDir();
  const config = await ConfigStore.load(path.join(dir, "config.json"));
  const identity = new ClientIdentityStore({ statePath: path.join(dir, "identity.json"), fetchLatestVersion: async () => null });
  const monitor = new CodexVersionMonitor({ command: await slowCommand(), probeTimeoutMs: 2000 });
  monitors.push(monitor);
  const started = performance.now();
  const server = await createCompactGateServer(config, undefined, undefined, undefined, undefined, monitor, identity);
  try {
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    expect(response.status).toBe(200);
    await response.json();
    const elapsed = performance.now() - started;
    expect(monitor.snapshot().local_client).toBeNull();
    expect(elapsed).toBeLessThan(400);
    if (shutdown) {
      const pending = monitor.refreshLocalVersion();
      await server.shutdown();
      await pending;
      expect(monitor.snapshot().last_checked_at).toBeNull();
    } else {
      await monitor.refreshLocalVersion();
      expect(monitor.snapshot().local_client?.raw_version).toBe("0.144.6");
    }
    console.info(`Synthetic version probe: HTTP completed in ${elapsed.toFixed(1)} ms during a 500 ms child delay.`);
  } finally { await server.shutdown(); }
});

it.each(["timeout", "close"])("ends a real slow probe on %s without publishing a late version", async action => {
  const monitor = new CodexVersionMonitor({ command: await slowCommand(), probeTimeoutMs: action === "timeout" ? 100 : 2000 });
  monitors.push(monitor);
  const started = performance.now();
  const pending = monitor.refreshLocalVersion();
  if (action === "close") {
    await new Promise(resolve => setTimeout(resolve, 75));
    await monitor.close();
  }
  await pending;
  expect(performance.now() - started).toBeLessThan(400);
  expect(monitor.snapshot()).toMatchObject({ local_source: "unavailable", local_client: null });
  if (action === "close") expect(monitor.snapshot().last_checked_at).toBeNull();
  else expect(monitor.snapshot().last_checked_at).toEqual(expect.any(String));
});

it.skipIf(process.platform === "win32")("ends the actual version child even if it handles SIGTERM", async () => {
  const command = path.join(await makeConfigDir(), "fixture-probe");
  await writeFile(command, `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => { fs.writeFileSync(__filename + '.term', 'ignored'); });
fs.writeFileSync(__filename + '.ready', String(process.pid));
setTimeout(() => process.exit(0), 1500);
`, { mode: 0o700 });
  const monitor = new CodexVersionMonitor({ command, probeTimeoutMs: 5000 });
  monitors.push(monitor);
  const pending = monitor.refreshLocalVersion();
  let pid = 0;
  await vi.waitFor(async () => { pid = Number(await readFile(command + ".ready", "utf8")); expect(pid).toBeGreaterThan(0); });
  await monitor.close();
  await pending;
  await expect(readFile(command + ".term")).rejects.toMatchObject({ code: "ENOENT" });
  expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
  expect(monitor.snapshot().last_checked_at).toBeNull();
});

it("coalesces periodic probes and ignores a cancelled result after restart", async () => {
  vi.useFakeTimers();
  const pending: Array<{ signal: AbortSignal; resolve: (value: string | null) => void }> = [];
  const probe = vi.fn((signal: AbortSignal) => new Promise<string | null>(resolve => pending.push({ signal, resolve })));
  const monitor = new CodexVersionMonitor({ probe, intervalMs: 10 });
  monitors.push(monitor);
  monitor.start();
  await vi.advanceTimersByTimeAsync(30);
  expect(probe).toHaveBeenCalledTimes(1);
  const old = monitor.refreshLocalVersion();
  expect(monitor.refreshLocalVersion()).toBe(old);
  const closing = monitor.close();
  expect(pending[0].signal.aborted).toBe(true);
  monitor.start();
  await vi.advanceTimersByTimeAsync(30);
  expect(probe).toHaveBeenCalledTimes(2);
  pending[0].resolve("codex-cli 0.139.0");
  await closing;
  const current = monitor.refreshLocalVersion();
  expect(probe).toHaveBeenCalledTimes(2);
  expect(monitor.snapshot().local_client).toBeNull();
  pending[1].resolve("codex-cli 0.144.6");
  await current;
  expect(monitor.snapshot().local_client?.raw_version).toBe("0.144.6");
  await monitor.close();
  await vi.advanceTimersByTimeAsync(100);
  await monitor.refreshLocalVersion();
  expect(probe).toHaveBeenCalledTimes(2);
});

it("reports an unexpected probe rejection and clears a stale successful version", async () => {
  const error = new Error("synthetic probe rejection");
  const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
  const probe = vi.fn().mockResolvedValueOnce("codex-cli 0.144.6").mockRejectedValueOnce(error);
  const monitor = new CodexVersionMonitor({ probe }); monitors.push(monitor);
  await monitor.refreshLocalVersion();
  expect(monitor.snapshot().local_source).toBe("local_cli");
  await monitor.refreshLocalVersion();
  expect(monitor.snapshot()).toMatchObject({ local_source: "unavailable", local_client: null });
  expect(diagnostics).toHaveBeenCalledWith("Codex version probe failed.", error);
});

it("reports a missing executable as unavailable", async () => {
  const monitor = new CodexVersionMonitor({ command: path.join(await makeConfigDir(), "missing-codex") });
  monitors.push(monitor);
  await monitor.refreshLocalVersion();
  expect(monitor.snapshot()).toMatchObject({ local_source: "unavailable", local_client: null, last_checked_at: expect.any(String) });
});
