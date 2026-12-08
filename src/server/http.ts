import http, {
  type IncomingMessage,
  type ServerResponse
} from "node:http";
import { handleConfigApi } from "./api-config-routes.js";
import { handleRuntimeApi } from "./api-runtime-routes.js";
import {
  isAnthropicProxyPath,
  proxyClaudeRequest
} from "./claude-proxy.js";
import { CompactionBridgeStore } from "./compaction-bridge.js";
import { ConfigError, ConfigStore } from "./config.js";
import { DebugCaptureWriter } from "./debug-capture.js";
import {
  sendJson,
  statusForError,
  summaryForError
} from "./http-utils.js";
import { RequestLogger, resolveLogDatabasePath } from "./logger.js";
import {
  ClientIdentityStore,
  resolveClientIdentityStatePath
} from "./client-identity-store.js";
import { proxyOpenAiRequest } from "./openai-proxy.js";
import { PrimaryFailoverState } from "./primary-failover.js";
import { ClaudeKeyPoolState } from "./claude-key-pool.js";
import { isV1Path } from "./routing.js";
import { serveStatic } from "./static-assets.js";
import { createStudioSnapshot, StudioEventBroadcaster } from "./studio-events.js";
import { CodexVersionMonitor } from "./codex-version.js";
import { retainUpstreamProxyAgents } from "./upstream-proxy-agent.js";
import { isLoopbackAddress } from "./request-profile.js";
import { tcpListenAddress } from "./health.js";

/**
 * Why a rejection reason rather than a boolean: the two headers fail for different
 * reasons and the operator needs to know which. A foreign `Origin` is a page
 * driving the API; a foreign `Host` is DNS rebinding, where a name the attacker
 * controls resolves to loopback so the request looks local. An absent header is
 * not suspicious — no browser omits `Origin` on a cross-origin write, and CLI
 * callers omit both.
 */
export function crossSiteApiRejection(req: IncomingMessage): string | null {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    return "Admin API is reachable from loopback peers only; remote peer refused.";
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return "Admin API rejected a request with an unparsable Origin.";
    }
    if (!/^https?:$/.test(originUrl.protocol) || originUrl.origin === "null" ||
      originUrl.username || originUrl.password || !isLoopbackHostname(originUrl.hostname)) {
      return "Admin API is reachable from this machine only; cross-site Origin refused.";
    }
  }

  const host = req.headers.host;
  if (typeof host === "string" && host.length > 0 && !isLoopbackHostname(hostnameOf(host))) {
    return "Admin API is reachable through a loopback address only; Host refused.";
  }

  return null;
}

function hostnameOf(hostHeader: string): string {
  // `Host` carries no scheme, and an IPv6 literal keeps its brackets, so the port
  // cannot be split off with a plain lastIndexOf(":").
  const trimmed = hostHeader.trim();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const colon = trimmed.indexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

function isLoopbackHostname(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return name === "localhost" ||
    name === "::1" ||
    name === "0:0:0:0:0:0:0:1" ||
    // The whole 127/8 block is loopback, not just 127.0.0.1.
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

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
  clientIdentity: ClientIdentityStore
): DebugCaptureWriter {
  const config = configStore.get();
  return DebugCaptureWriter.fromConfig(
    config.logging.capture_dir,
    config.logging.capture_body_max_bytes,
    config.logging.capture_dir_max_bytes,
    (capturePaths) => {
      const entries = logger.markCapturesPurged(capturePaths, CAPTURE_PURGE_SNAPSHOT_THRESHOLD);
      if (capturePaths.length > CAPTURE_PURGE_SNAPSHOT_THRESHOLD) {
        studioEvents.broadcastSnapshot(
          { ...createStudioSnapshot(configStore, studioEvents.listen, logger, codexVersionMonitor, clientIdentity), logs_invalidated: true }
        );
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
  const notifyLogPrune = () => studioEvents.broadcastSnapshot({
    ...createStudioSnapshot(configStore, studioEvents.listen, actualLogger, codexVersionMonitor, clientIdentity),
    logs_invalidated: true
  });
  actualLogger.addEventListener("storage-pruned", notifyLogPrune);
  let pendingCaptureWriter: DebugCaptureWriter | undefined;
  try {
    actualLogger.providerStateRecovery.configureRetention(configStore.get().primary_failover.state_recovery_retention_hours ?? 0);
    pendingCaptureWriter = captureWriter ?? createDebugCaptureWriter(
      configStore, actualLogger, studioEvents, codexVersionMonitor, clientIdentity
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
  const primaryFailover = new PrimaryFailoverState();
  const claudeKeyPool = new ClaudeKeyPoolState();
  const stopIdentityUpdates = clientIdentity.subscribe(() => {
    studioEvents.broadcastSnapshot(
      createStudioSnapshot(configStore, studioEvents.listen, actualLogger, codexVersionMonitor, clientIdentity)
    );
  });
  void clientIdentity.start().catch((error) => {
    console.error("Client identity startup refresh failed.", error);
  });
  const requests = new Set<Promise<void>>();
  const server = http.createServer((req, res) => {
    const request = routeRequest(
      req,
      res,
      configStore,
      actualLogger,
      actualCaptureWriter,
      compactionBridge,
      studioEvents,
      primaryFailover,
      codexVersionMonitor,
      claudeKeyPool,
      clientIdentity
    );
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

async function routeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  configStore: ConfigStore,
  logger: RequestLogger,
  captureWriter: DebugCaptureWriter,
  compactionBridge: CompactionBridgeStore,
  studioEvents: StudioEventBroadcaster,
  primaryFailover: PrimaryFailoverState,
  codexVersionMonitor: CodexVersionMonitor,
  claudeKeyPool: ClaudeKeyPoolState,
  clientIdentity: ClientIdentityStore
): Promise<void> {
  try {
    const url = parseRequestUrl(req.url);

    if (url.pathname.startsWith("/api/")) {
      // The admin API has no credential of its own, so a browser page the user
      // happens to visit was able to drive it: `readJsonBody` ignores
      // Content-Type, which makes a `text/plain` POST a CORS "simple request"
      // that needs no preflight, and the write lands before any response is read.
      // Pointing `primary.base_url` at an attacker that way hands over every key
      // and conversation that follows. Both headers below are set by browsers and
      // omitted by CLI callers, so loopback-only checks close the hole without
      // touching curl, the e2e script, or the agent launchers.
      const forbidden = crossSiteApiRejection(req);
      if (forbidden) {
        sendJson(res, 403, { error: forbidden });
        return;
      }

      const handled =
        await handleConfigApi(
          req, res, url, configStore, logger, captureWriter, studioEvents,
          codexVersionMonitor, primaryFailover, clientIdentity
        ) ||
        await handleRuntimeApi(
          req, res, url, configStore, logger, captureWriter, studioEvents,
          primaryFailover, codexVersionMonitor, clientIdentity
        );
      if (!handled) {
        sendJson(res, 404, { error: "API endpoint not found." });
      }
      return;
    }

    if (isAnthropicProxyPath(url.pathname)) {
      await proxyClaudeRequest(
        req,
        res,
        url,
        configStore,
        logger,
        captureWriter,
        studioEvents,
        claudeKeyPool,
        clientIdentity
      );
      return;
    }

    if (isV1Path(url.pathname) ||
      (req.method === "GET" && url.pathname === "/models") ||
      (req.method === "POST" && url.pathname === "/chat/completions")) {
      await proxyOpenAiRequest(
        req,
        res,
        url,
        configStore,
        logger,
        captureWriter,
        compactionBridge,
        studioEvents,
        primaryFailover,
        codexVersionMonitor,
        clientIdentity
      );
      return;
    }

    await serveStatic(req, res, url);
  } catch (error) {
    if (res.headersSent || res.destroyed) throw error;
    sendJson(res, statusForError(error), { error: summaryForError(error) });
  }
}

function parseRequestUrl(value: string | undefined): URL {
  try {
    return new URL(value ?? "/", "http://compactgate.local");
  } catch {
    throw new ConfigError("Malformed request URL.");
  }
}
