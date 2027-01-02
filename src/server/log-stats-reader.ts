import { Worker } from "node:worker_threads";
import type { LogAnalyticsSnapshot, RequestLogPage } from "../shared/types.js";
import type { LogStatsOptions } from "./logger-analytics.js";
import type { LogPageOptions } from "./logger-helpers.js";

const MAX_PENDING_STATS = 8;
const STATS_TIMEOUT_MS = 60_000;

export class LogStatsBusyError extends Error {
  constructor() {
    super("Log statistics are busy; retry after the current queries finish.");
    this.name = "LogStatsBusyError";
  }
}

type StatsRequest = { kind: "stats"; options: LogStatsOptions };
type PageRequest = { kind: "page"; options: LogPageOptions };
export type LogReadRequest = StatsRequest | PageRequest;
type LogReadResult = LogAnalyticsSnapshot | RequestLogPage;

interface ReadJob {
  id: number;
  request: LogReadRequest;
  complete(snapshot?: LogReadResult, error?: unknown): void;
}

type StatsReply = {
  id: number;
  snapshot?: LogReadResult;
  error?: { name: string; message: string };
};

export class LogStatsReader {
  private worker: Worker | null = null;
  private stopping: Promise<void> | null = null;
  private closed = false;
  private sequence = 0;
  private active: ReadJob | null = null;
  private readonly queue: ReadJob[] = [];
  private readonly maintenance: Array<{ run(): void; reject(error: unknown): void }> = [];
  private maintaining = false;
  private held = false;
  private deadline: NodeJS.Timeout | null = null;

  constructor(private readonly databasePath: string) {}

  read(options: LogStatsOptions, signal?: AbortSignal): Promise<LogAnalyticsSnapshot> {
    return this.enqueue({ kind: "stats", options: { ...options } }, signal);
  }

  readPage(options: LogPageOptions, signal?: AbortSignal): Promise<RequestLogPage> {
    return this.enqueue({ kind: "page", options: {
      ...options, ...(options.drilldown ? { drilldown: { ...options.drilldown } } : {})
    } }, signal);
  }

  private enqueue(request: StatsRequest, signal?: AbortSignal): Promise<LogAnalyticsSnapshot>;
  private enqueue(request: PageRequest, signal?: AbortSignal): Promise<RequestLogPage>;
  private enqueue(request: LogReadRequest, signal?: AbortSignal): Promise<LogReadResult> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) return Promise.reject(new Error("Log statistics reader is closed."));
    const pendingStats = this.queue.filter(job => job.request.kind === "stats").length +
      Number(this.active?.request.kind === "stats");
    if (request.kind === "stats" && pendingStats >= MAX_PENDING_STATS) {
      return Promise.reject(new LogStatsBusyError());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const job: ReadJob = {
        id: ++this.sequence,
        request,
        complete(snapshot, error) {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", abort);
          if (error !== undefined) reject(error);
          else resolve(snapshot!);
        }
      };
      const abort = () => {
        const index = this.queue.indexOf(job);
        if (index >= 0) this.queue.splice(index, 1);
        // SQLite cannot be interrupted on Node 22; retain the active slot until it finishes.
        job.complete(undefined, signal!.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(job);
      this.dispatch();
    });
  }

  /** Starts the worker ahead of the first request so its startup (module
   * load, read-only connection, pragmas) overlaps with server startup instead
   * of a user-facing read. Failures surface on the next real request. */
  prewarm(): void {
    if (this.closed || this.worker || this.stopping) return;
    try {
      this.startWorker();
    } catch {
      // A spawn failure is reported by the next queued request.
    }
  }

  /** Waits for the active query, then holds the queue idle until the returned
   * release runs. Storage maintenance holds every reader so main-thread writes
   * never overlap a worker read transaction; holds run in request order. */
  hold(): Promise<() => void> {
    if (this.closed) return Promise.reject(new Error("Log statistics reader is closed."));
    return new Promise((resolve, reject) => {
      this.maintenance.push({
        run: () => {
          this.held = true;
          resolve(() => {
            this.held = false;
            this.dispatch();
          });
        },
        reject
      });
      this.dispatch();
    });
  }

  close(): Promise<void> {
    this.closed = true;
    this.failPending(new Error("Log statistics reader is closed."));
    return this.stopWorker();
  }

  private dispatch(): void {
    if (this.active || this.maintaining || this.closed || this.stopping || this.held) return;
    // Checkpoint/reclamation must run after the real read transaction, even if its caller aborted.
    this.maintaining = true;
    try {
      while (!this.held && this.maintenance.length > 0) this.maintenance.shift()!.run();
    } finally {
      this.maintaining = false;
    }
    if (this.held || this.queue.length === 0 || this.closed) return;
    this.active = this.queue.shift()!;
    try {
      const worker = this.worker ?? this.startWorker();
      worker.ref();
      // Keep the existing statistics budget; searches gain no new cap or deadline.
      if (this.active.request.kind === "stats") {
        this.deadline = setTimeout(() => {
          this.deadline = null;
          this.active?.complete(undefined, new Error("Log statistics query exceeded its 60 second deadline."));
          this.active = null;
          void this.stopWorker();
        }, STATS_TIMEOUT_MS);
      }
      worker.postMessage({ id: this.active.id, ...this.active.request });
    } catch (error) {
      this.failPending(error);
      void this.stopWorker();
    }
  }

  private startWorker(): Worker {
    const source = import.meta.url.endsWith(".ts");
    const entry = new URL(source ? "./log-stats-worker.ts" : "./log-stats-worker.js", import.meta.url);
    // Development uses the installed TS loader; compiled deployments only load JavaScript.
    const url = source ? new URL(`data:text/javascript,${encodeURIComponent(
      `import { tsImport } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))};\n` +
      `await tsImport(${JSON.stringify(entry.href)}, ${JSON.stringify(import.meta.url)});`
    )}`) : entry;
    const worker = new Worker(url, {
      workerData: { databasePath: this.databasePath },
      execArgv: [],
      name: "compactgate-log-stats"
    });
    this.worker = worker;
    worker.on("message", (reply: StatsReply) => {
      if (this.worker !== worker || reply.id !== this.active?.id) return;
      this.clearDeadline();
      const error = reply.error ? Object.assign(new Error(reply.error.message), { name: reply.error.name }) : undefined;
      this.active.complete(reply.snapshot, error);
      this.active = null;
      worker.unref();
      this.dispatch();
    });
    worker.once("error", (error) => {
      if (this.worker !== worker) return;
      this.failPending(error);
      void this.stopWorker();
    });
    worker.once("exit", (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.failPending(new Error(`Log statistics worker exited unexpectedly (${code}).`));
    });
    return worker;
  }

  private failPending(error: unknown): void {
    this.clearDeadline();
    this.active?.complete(undefined, error);
    this.active = null;
    for (const job of this.queue.splice(0)) job.complete(undefined, error);
    for (const job of this.maintenance.splice(0)) job.reject(error);
  }

  private clearDeadline(): void {
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = null;
  }

  private stopWorker(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return this.stopping ?? Promise.resolve();
    const stopping = worker.terminate().then(() => undefined);
    this.stopping = stopping;
    void stopping.then(() => {
      this.stopping = null;
      this.dispatch();
    }, (error) => {
      this.stopping = null;
      this.failPending(error);
      console.error("Log statistics worker shutdown failed.", error);
    });
    return stopping;
  }
}
