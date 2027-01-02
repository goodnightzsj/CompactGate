import { spawnSync } from "node:child_process";
import path from "node:path";
import { ConfigStore, parseListenAddress } from "./config.js";
import { listConfigBackups } from "./config-file-repository.js";
import { createCompactGateServer, createRequestLogger } from "./http.js";
import { tcpListenAddress } from "./health.js";

// The launchd label names the job, not the process. Without this the kernel
// name stays "node" and the command line shows the nvm path and dist/server/main.js,
// so the service is unrecognisable in Activity Monitor, `ps` and `top`.
// setproctitle replaces both comm and argv, which also makes the process
// greppable by name — the tradeoff is that the argv path is no longer visible
// there; `launchctl print gui/$(id -u)/compactgate` still has it.
process.title = "compactgate";

const configPath = process.env.COMPACTGATE_CONFIG ?? "compactgate.json";

/** How long a shutdown waits for in-flight proxied requests before cutting them. */
const SHUTDOWN_GRACE_MS = 3_000;

const configStore = await loadConfigStore(configPath);
const { host, port } = parseListenAddress(configStore.get().listen);
const logger = createRequestLogger(configStore);
const server = await createCompactGateServer(configStore, logger);
// Warm the log read workers while the console is still loading, so the first
// statistics snapshot or filtered log page skips the worker startup wait.
logger.prewarmReadWorkers();

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    const target = configStore.get().listen;
    const details = describeListener(port);

    console.error(`CompactGate could not start because ${target} is already in use.`);
    if (details) {
      console.error("Current listener:");
      console.error(details);
    } else {
      console.error(`Inspect it with: lsof -nP -iTCP:${port} -sTCP:LISTEN`);
    }
    console.error("Use `npm restart` to replace the existing CompactGate service.");
  } else {
    console.error("CompactGate failed to start.");
    console.error(error);
  }
  shutdown("Startup failure", 1);
});

server.listen(port, host, () => {
  const listen = tcpListenAddress(server);
  if (!listen) throw new Error("CompactGate expected a bound TCP listener.");
  console.log(`CompactGate listening on http://${listen}`);
  console.log(`OpenAI-compatible base URL: http://${listen}/v1`);
  console.log(`Log database: ${logger.getDatabasePath()}`);
});

/**
 * launchd supervises this process with KeepAlive{SuccessfulExit:false}, so the
 * exit code is a signal, not a formality: exit 0 means "stopped on purpose, do
 * not relaunch", anything else means "crashed, bring it back".
 *
 * Without this, SIGTERM hit Node's default handler and the process died by
 * signal (reported as a failure) — so `npm stop` would be undone by an immediate
 * relaunch. It also means the `close` handler that checkpoints the WAL and
 * closes SQLite ran on shutdown paths that never happened, leaving the -wal file
 * for the next boot to recover.
 */
let shuttingDown = false;
function shutdown(reason: string, exitCode = 0): void {
  // A second signal skips the remaining asynchronous drain. Like the deadline,
  // it can only run once any synchronous database work returns to the event loop.
  if (shuttingDown) {
    console.error(`${reason} again during shutdown; exiting immediately.`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`${reason}; shutting down.`);

  const deadline = setTimeout(() => {
    console.error("CompactGate shutdown timed out before persistence drained.");
    process.exit(1);
  }, 10_000);
  void server.shutdown(SHUTDOWN_GRACE_MS).then(() => {
    clearTimeout(deadline);
    process.exit(exitCode);
  }, (error) => {
    console.error("CompactGate failed to shut down cleanly.", error);
    process.exit(1);
  });
}

process.on("SIGTERM", () => shutdown("Received SIGTERM"));
process.on("SIGINT", () => shutdown("Received SIGINT"));

function describeListener(port: number): string | null {  const result = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
    encoding: "utf8"
  });

  if (result.error) {
    return null;
  }

  const output = result.stdout.trim();
  return output.length > 0 ? output : null;
}

/**
 * A malformed or invalid config file used to exit with a bare unhandled
 * rejection, and the prior backups sitting beside it are only reachable
 * through the HTTP API of the service that just failed to start. Deliberately
 * no auto-restore — `restoreBackup` requires an explicit confirmation for the
 * same reason — but the operator does get told what broke and how to recover.
 */
async function loadConfigStore(target: string): Promise<ConfigStore> {
  try {
    return await ConfigStore.load(target);
  } catch (error) {
    const resolved = path.resolve(target);
    console.error(`CompactGate could not load its config from ${resolved}.`);
    console.error(error instanceof Error ? error.message : error);

    const backups = await listConfigBackups(target).catch(() => []);
    if (backups.length > 0) {
      console.error("");
      console.error("Version backups beside it, newest first:");
      for (const backup of backups.slice(0, 5)) {
        console.error(`  ${backup.id}  ${backup.created_at}  ${backup.size_bytes} bytes`);
      }
      console.error("");
      console.error("Restore one with:");
      console.error(`  cp ${path.join(path.dirname(resolved), backups[0].id)} ${resolved}`);
    }

    process.exit(1);
  }
}
