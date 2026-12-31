import http from "node:http";
import { ClaudeKeyPoolState } from "./claude-key-pool.js";
import {
  ClientIdentityStore,
  resolveClientIdentityStatePath
} from "./client-identity-store.js";
import { CodexVersionMonitor } from "./codex-version.js";
import { CompactionBridgeStore } from "./compaction-bridge.js";
import { ConfigStore } from "./config.js";
import { DebugCaptureWriter } from "./debug-capture.js";
import { tcpListenAddress } from "./health.js";
import { RequestLogger, resolveLogDatabasePath } from "./logger.js";
import { LiveRequestTracker } from "./live-requests.js";
import { PrimaryFailoverState } from "./primary-failover.js";
import { routeRequest } from "./request-router.js";
import {
  runtimeStudioSnapshot,
  type ServerRuntime
} from "./server-runtime.js";
import {
  createStudioSnapshot,
  StudioEventBroadcaster
} from "./studio-events.js";
import { retainUpstreamProxyAgents } from "./upstream-proxy-agent.js";

export function createRequestLogger(configStore: ConfigStore): RequestLogger {
  const config = configStore.get();
  return new RequestLogger(
    config.logging.keep_recent,
    resolveLogDatabasePath(configStore.getConfigPath()),
    {
      maxDatabaseBytes: config.logging.max_database_bytes,
      deferStoragePrune: true
    }
  );
}

/**
 * Past this many rows in one prune pass, converge open Studios with a single
 * snapshot instead of one `update` frame each. Lowering the directory cap can
 * purge the entire capture directory at once, and the per-row loop wrote every
 * frame synchronously to every connected client.
 */
const CAPTURE_PURGE_SNAPSHOT_THRESHOLD = 50;

export type CompactGateServer = http.Server & { shutdown(graceMs?: number): Promise<void> };

export function createClientIdentityStore(configStore: ConfigStore): ClientIdentityStore {
  return new ClientIdentityStore({
    statePath: resolveClientIdentityStatePath(configStore.getConfigPath())
  });
}

function createDebugCaptureWriter(
  configStore: ConfigStore,
  logger: RequestLogger,
  studioEvents: StudioEventBroadcaster,
  codexVersionMonitor: CodexVersionMonitor,
  clientIdentity: ClientIdentityStore,
  primaryFailover: PrimaryFailoverState,
  claudeKeyPool: ClaudeKeyPoolState
): DebugCaptureWriter {
  const config = configStore.get();
  return DebugCaptureWriter.fromConfig(
    config.logging.capture_dir,
    config.logging.capture_body_max_bytes,
    config.logging.capture_dir_max_bytes,
    (capturePaths) => {
      const entries = logger.markCapturesPurged(capturePaths, CAPTURE_PURGE_SNAPSHOT_THRESHOLD);
      if (capturePaths.length > CAPTURE_PURGE_SNAPSHOT_THRESHOLD) {
        studioEvents.broadcastSnapshot({
          ...createStudioSnapshot(
            configStore, studioEvents.listen, logger, codexVersionMonitor, clientIdentity, primaryFailover, claudeKeyPool
          ),
          logs_invalidated: true
        });
        return;
      }
      if (entries.length === 0) {
        return;
      }

      for (const entry of entries) {
        studioEvents.broadcastLog(entry, "update");
      }
    }
  );
}

export async function createCompactGateServer(
  configStore: ConfigStore,
  logger?: RequestLogger,
  captureWriter?: DebugCaptureWriter,
  compactionBridge = new CompactionBridgeStore(),
  studioEvents = new StudioEventBroadcaster(),
  codexVersionMonitor = new CodexVersionMonitor(),
  clientIdentity = createClientIdentityStore(configStore)
): Promise<CompactGateServer> {
  await clientIdentity.load();
  const actualLogger = logger ?? createRequestLogger(configStore);
  const primaryFailover = new PrimaryFailoverState();
  const claudeKeyPool = new ClaudeKeyPoolState();
  const notifyLogPrune = () => studioEvents.broadcastSnapshot({
    ...createStudioSnapshot(
      configStore, studioEvents.listen, actualLogger, codexVersionMonitor, clientIdentity, primaryFailover, claudeKeyPool
    ),
    logs_invalidated: true
  });
  actualLogger.addEventListener("storage-pruned", notifyLogPrune);
  let pendingCaptureWriter: DebugCaptureWriter | undefined;
  try {
    actualLogger.providerStateRecovery.configureRetention(configStore.get().primary_failover.state_recovery_retention_hours ?? 0);
    pendingCaptureWriter = captureWriter ?? createDebugCaptureWriter(
      configStore, actualLogger, studioEvents, codexVersionMonitor, clientIdentity, primaryFailover, claudeKeyPool
    );
    codexVersionMonitor.start();
  } catch (error) {
    // Ownership transfers only when construction succeeds. Undo our listener
    // and finish startup pruning before releasing a logger created here.
    await codexVersionMonitor.close();
    actualLogger.removeEventListener("storage-pruned", notifyLogPrune);
    try {
      try {
        if (!captureWriter) await pendingCaptureWriter?.flush();
      } finally {
        if (!logger) await actualLogger.close();
      }
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "CompactGate startup and cleanup failed.", { cause: error });
    }
    throw error;
  }
  const actualCaptureWriter = pendingCaptureWriter;
  const releaseUpstreamAgents = retainUpstreamProxyAgents();
  const liveRequests = new LiveRequestTracker();
  const runtime: ServerRuntime = {
    configStore,
    logger: actualLogger,
    captureWriter: actualCaptureWriter,
    compactionBridge,
    studioEvents,
    primaryFailover,
    codexVersionMonitor,
    claudeKeyPool,
    clientIdentity,
    liveRequests
  };
  liveRequests.addEventListener("change", () => {
    studioEvents.broadcastLive(liveRequests.snapshot());
  });
  const stopIdentityUpdates = clientIdentity.subscribe(() => {
    studioEvents.broadcastSnapshot(runtimeStudioSnapshot(runtime));
  });
  void clientIdentity.start().catch((error) => {
    console.error("Client identity startup refresh failed.", error);
  });
  const requests = new Set<Promise<void>>();
  const server = http.createServer((req, res) => {
    const request = routeRequest(req, res, runtime);
    requests.add(request);
    void request.then(() => requests.delete(request), (error) => {
      requests.delete(request);
      console.error("CompactGate request finalization failed.", error);
      res.destroy();
    });
  });
  server.on("listening", () => { studioEvents.listen = tcpListenAddress(server); });
  server.on("upgrade", (_req, socket) => {
    // HTTP no longer owns upgraded sockets, including half-open peers rejected here.
    socket.once("error", () => socket.destroy());
    socket.end(
      "HTTP/1.1 426 Upgrade Required\r\n" +
      "Connection: close\r\n" +
      "Content-Length: 0\r\n\r\n",
      () => socket.destroy()
    );
  });
  let resourceClose: Promise<void> | undefined;
  function closeResources(): Promise<void> {
    resourceClose ??= drainResources();
    return resourceClose;
  }
  async function drainResources(): Promise<void> {
    primaryFailover.closeAdmission();
    claudeKeyPool.closeAdmission();
    stopIdentityUpdates();
    studioEvents.close();
    const versionClosed = codexVersionMonitor.close();
    clientIdentity.close();
    configStore.oauth.close();
    // HTTP completion is earlier than proxy finally/capture persistence.
    const failures: unknown[] = [];
    const collectFailures = (results: PromiseSettledResult<unknown>[]) => {
      for (const result of results) if (result.status === "rejected") failures.push(result.reason);
    };
    collectFailures(await Promise.allSettled(requests));
    try { releaseUpstreamAgents(); } catch (error) { failures.push(error); }
    try { await actualCaptureWriter.flush(); } catch (error) { failures.push(error); }
    collectFailures(await Promise.allSettled([clientIdentity.flush(), configStore.oauth.flush(), versionClosed]));
    actualLogger.removeEventListener("storage-pruned", notifyLogPrune);
    try { await actualLogger.close(); } catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "CompactGate resource shutdown failed.", { cause: failures[0] });
  }
  server.once("close", () => {
    void closeResources().catch((error) => console.error("CompactGate resource shutdown failed.", error));
  });
  let shutdown: Promise<void> | undefined;
  return Object.assign(server, {
    shutdown(graceMs = 3_000): Promise<void> {
      shutdown ??= (async () => {
        // Stop admission before waiting for connections so queued requests settle now.
        primaryFailover.closeAdmission();
        claudeKeyPool.closeAdmission();
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
            else resolve();
          });
        });
        studioEvents.close();
        server.closeIdleConnections();
        const deadline = setTimeout(() => server.closeAllConnections(), graceMs);
        try {
          await closed;
          await closeResources();
        } finally {
          clearTimeout(deadline);
        }
      })();
      return shutdown;
    }
  });
}
