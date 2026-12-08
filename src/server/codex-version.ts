import { spawn } from "node:child_process";
import type {
  CodexClientInfo,
  CodexVersionStatus,
  OpenAiCompactionMode,
  RequestLogEntry
} from "../shared/types.js";

export type {
  CodexClientInfo,
  CodexObservedClient,
  CodexVersionStatus
} from "../shared/types.js";

export const CODEX_REMOTE_V2_DEFAULT_FROM = "0.140.0";
export const CODEX_PROTOCOL_LOG_LIMIT = 200;
const DEFAULT_VERSION_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;

export type CodexObservedProtocol = OpenAiCompactionMode;
export type CodexProtocolSummary = CodexVersionStatus["observed_protocol"];

/**
 * Every product token Codex has been observed sending, longest alternative first
 * so `codex_cli_rs` is not truncated to `codex_cli`. `codex_exec` and
 * `codex_cli_rs` were missing until the identity work needed them: both appear in
 * the request log, and treating them as unrecognised clients meant the protocol
 * baseline and the CLI-passthrough check both misread real Codex traffic.
 */
const CODEX_CLIENT_USER_AGENT =
  /(?:^|\s)(codex(?:_cli_rs|-tui|_tui|-cli|_cli|_exec|-exec)?)[\/: ]([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9][A-Za-z0-9.-]*)?)/i;

interface CodexVersionMonitorOptions {
  intervalMs?: number;
  probeTimeoutMs?: number;
  command?: string;
  now?: () => Date;
  probe?: (signal: AbortSignal) => string | null | Promise<string | null>;
}

interface ObservedClientState {
  client: CodexClientInfo;
  lastObservedAt: string;
  protocols: Set<CodexObservedProtocol>;
}

export function parseCodexClientUserAgent(value: string | null | undefined): CodexClientInfo | null {
  if (!value) {
    return null;
  }

  const match = value.match(CODEX_CLIENT_USER_AGENT);
  if (!match) {
    return null;
  }

  return parseCodexClientVersion(match[1], match[2]);
}

export function parseCodexVersionOutput(value: string | null | undefined): CodexClientInfo | null {
  if (!value) {
    return null;
  }

  const match = value.match(/(?:^|\s)(codex(?:-tui|-cli)?)[\s\/:]+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9][A-Za-z0-9.-]*)?)/i);
  return match ? parseCodexClientVersion(match[1], match[2]) : null;
}

export function parseCodexClientVersion(name: string, rawVersion: string): CodexClientInfo {
  const match = rawVersion.match(/^(\d+)\.(\d+)\.(\d+)(?:[-+]([A-Za-z0-9][A-Za-z0-9.-]*))?$/);
  const baseVersion = match ? `${match[1]}.${match[2]}.${match[3]}` : null;
  const variant = match?.[4] ?? null;
  return {
    name,
    raw_version: rawVersion,
    base_version: baseVersion,
    variant,
    is_fork: variant !== null
  };
}

export function effectiveCodexProtocol(baseVersion: string | null): CodexObservedProtocol | null {
  if (!baseVersion) {
    return null;
  }

  const match = baseVersion.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    return null;
  }

  const [major, minor, patch] = match.slice(1).map(Number);
  const [boundaryMajor, boundaryMinor, boundaryPatch] = CODEX_REMOTE_V2_DEFAULT_FROM
    .split(".")
    .map(Number);
  const isV2 = major > boundaryMajor ||
    (major === boundaryMajor && (minor > boundaryMinor || (minor === boundaryMinor && patch >= boundaryPatch)));
  return isV2 ? "remote_v2" : "remote_v1";
}

export class CodexVersionMonitor {
  private readonly intervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly command: string;
  private readonly now: () => Date;
  private readonly probe: NonNullable<CodexVersionMonitorOptions["probe"]>;
  private localClient: CodexClientInfo | null = null;
  private localSource: "local_cli" | "unavailable" = "unavailable";
  private lastCheckedAt: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: { controller: AbortController; promise: Promise<void> } | null = null;
  private closed = false;

  constructor(options: CodexVersionMonitorOptions = {}) {
    this.intervalMs = normalizeInterval(options.intervalMs, DEFAULT_VERSION_POLL_INTERVAL_MS);
    this.probeTimeoutMs = normalizeInterval(options.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
    this.command = options.command ?? "codex";
    this.now = options.now ?? (() => new Date());
    this.probe = options.probe ?? (signal => probeCodexVersion(this.command, this.probeTimeoutMs, signal));
  }

  start(): void {
    if (this.timer) {
      return;
    }

    this.closed = false;
    void this.refreshLocalVersion();
    this.timer = setInterval(() => { void this.refreshLocalVersion(); }, this.intervalMs);
    this.timer.unref?.();
  }

  close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closed = true;
    const pending = this.inFlight;
    pending?.controller.abort();
    return pending?.promise ?? Promise.resolve();
  }

  refreshLocalVersion(): Promise<void> {
    if (this.closed) return this.inFlight?.promise ?? Promise.resolve();
    if (this.inFlight && !this.inFlight.controller.signal.aborted) return this.inFlight.promise;
    const checkedAt = this.now().toISOString();
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => controller.signal.aborted ? null : this.probe(controller.signal))
      .catch(error => {
        if (!controller.signal.aborted) console.error("Codex version probe failed.", error);
        return null;
      }).then(output => {
        if (this.inFlight?.controller !== controller || controller.signal.aborted) return;
        this.lastCheckedAt = checkedAt;
        this.localClient = parseCodexVersionOutput(output);
        this.localSource = this.localClient ? "local_cli" : "unavailable";
      }).finally(() => {
        if (this.inFlight?.controller === controller) this.inFlight = null;
      });
    this.inFlight = { controller, promise };
    return promise;
  }

  snapshot(logs: readonly Pick<RequestLogEntry, "user_agent" | "compaction_mode" | "time">[] = []): CodexVersionStatus {
    const observedClientsByKey = new Map<string, ObservedClientState>();
    const observedProtocols = new Set<CodexObservedProtocol>();
    let observedAt: string | null = null;
    for (const entry of logs) {
      if (!entry.compaction_mode) {
        continue;
      }

      observedProtocols.add(entry.compaction_mode);
      if (observedAt === null || entry.time > observedAt) {
        observedAt = entry.time;
      }

      const client = parseCodexClientUserAgent(entry.user_agent);
      if (!client) {
        continue;
      }

      const current = observedClientsByKey.get(observedClientKey(client));
      const next: ObservedClientState = current ?? {
        client,
        lastObservedAt: entry.time,
        protocols: new Set<CodexObservedProtocol>()
      };
      next.client = client;
      if (entry.time >= next.lastObservedAt) {
        next.lastObservedAt = entry.time;
      }
      next.protocols.add(entry.compaction_mode);
      observedClientsByKey.set(observedClientKey(client), next);
    }

    const observedClients = [...observedClientsByKey.values()]
      .sort((left, right) => right.lastObservedAt.localeCompare(left.lastObservedAt))
      .slice(0, 8)
      .map((item) => ({
        ...item.client,
        last_observed_at: item.lastObservedAt,
        protocols: [...item.protocols].sort()
      }));
    const observedProtocol = summarizeProtocols(observedProtocols);
    if (observedProtocol !== "unknown") {
      return {
        local_client: this.localClient,
        local_source: this.localSource,
        last_checked_at: this.lastCheckedAt,
        observed_clients: observedClients,
        observed_protocol: observedProtocol,
        observed_at: observedAt,
        protocol_source: "request",
        confidence: "observed",
        v2_default_from: CODEX_REMOTE_V2_DEFAULT_FROM
      };
    }

    const inferredProtocol = effectiveCodexProtocol(this.localClient?.base_version ?? null);
    return {
      local_client: this.localClient,
      local_source: this.localSource,
      last_checked_at: this.lastCheckedAt,
      observed_clients: observedClients,
      observed_protocol: inferredProtocol ?? "unknown",
      observed_at: observedAt,
      protocol_source: inferredProtocol ? "version_baseline" : "none",
      confidence: inferredProtocol ? "inferred" : "unknown",
      v2_default_from: CODEX_REMOTE_V2_DEFAULT_FROM
    };
  }
}

function observedClientKey(client: CodexClientInfo): string {
  return `${client.name}:${client.raw_version}`;
}

function summarizeProtocols(protocols: Set<CodexObservedProtocol>): CodexProtocolSummary {
  if (protocols.size === 0) {
    return "unknown";
  }

  if (protocols.size === 1) {
    return [...protocols][0];
  }

  return "mixed";
}

function normalizeInterval(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value && value > 0 ? Math.floor(value) : fallback;
}

function probeCodexVersion(command: string, timeoutMs: number, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== "win32";
    const child = spawn(command, ["--version"], { detached: processGroup, stdio: ["ignore", "pipe", "pipe"] });
    const output: Buffer[][] = [[], []];
    let stopped = false;
    let failed = false;
    let cleanupError: unknown;
    const cancel = () => {
      if (stopped) return;
      stopped = true;
      try {
        // CLI launchers can exit while their executable still owns these pipes.
        if (processGroup && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") { cleanupError = error; child.kill("SIGKILL"); }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timeout = setTimeout(cancel, timeoutMs);
    signal.addEventListener("abort", cancel, { once: true });
    for (const [index, pipe] of [child.stdout, child.stderr].entries()) {
      let bytes = 0;
      pipe.on("data", (chunk: Buffer) => {
        if (stopped) return;
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { cancel(); return; }
        output[index].push(chunk);
      });
      pipe.once("error", () => { failed = true; cancel(); });
    }
    child.once("error", () => { failed = true; cancel(); });
    child.once("close", code => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      if (cleanupError) reject(cleanupError);
      else resolve(stopped || failed || code !== 0 ? null : output.map(chunks => Buffer.concat(chunks).toString("utf8")).join("\n"));
    });
  });
}
