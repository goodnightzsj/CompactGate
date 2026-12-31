import type { KeyAdmissionPolicy } from "../shared/types.js";
import { ConfigError } from "./config-internals.js";
import { UpstreamRequestError } from "./upstream-client-shared.js";

export type AdmissionErrorCode = "admission_queue_full" | "admission_timeout" | "admission_closed";

/** Local admission verdict: never an upstream failure and never charged to key health. */
export class AdmissionError extends ConfigError {
  readonly code: AdmissionErrorCode;

  constructor(code: AdmissionErrorCode, message: string) {
    super(message, code === "admission_closed" ? 503 : 429);
    this.name = "AdmissionError";
    this.code = code;
  }

  get type(): "rate_limit_error" | "server_error" {
    return this.status === 429 ? "rate_limit_error" : "server_error";
  }
}

function cancelledError(): UpstreamRequestError {
  return new UpstreamRequestError("Client disconnected while waiting for admission.", {
    kind: "client_cancel",
    status: null,
    responseBody: Buffer.alloc(0),
    responseBodyTruncated: false,
    responseHeaders: {},
    firstTokenMs: null,
    streamSummary: null,
    clientDisconnectPhase: "before_terminal"
  });
}

export type AdmissionOutcome<T> = { status: "acquired"; value: T } | { status: "stale" };

export interface AdmissionAcquireOptions<T> {
  active: () => number;
  isCurrent: () => boolean;
  tryReserve: () => T | null;
  signal?: AbortSignal;
  /** Remaining total request budget; queue wait never outlives it. */
  remainingMs: number;
  label: string;
}

interface Waiter<T> {
  active: () => number;
  isCurrent: () => boolean;
  tryReserve: () => T | null;
  maxInFlight: number;
  resolve: (outcome: AdmissionOutcome<T>) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
  settled: boolean;
}

/**
 * In-process FIFO admission gate keyed by a candidate instance object (the
 * pool's health record). Capacity is read from the instance's own active count
 * and reservation happens synchronously inside `tryReserve`, so concurrent
 * callers can never exceed `max_in_flight`. Waiters are bounded by
 * `max_pending`, `max_wait_ms`, the caller's remaining request budget, client
 * cancellation, config invalidation and shutdown.
 */
export class AdmissionGate {
  private readonly queues = new Map<object, Waiter<unknown>[]>();
  private closed = false;

  async acquire<T>(
    instance: object,
    policy: KeyAdmissionPolicy,
    options: AdmissionAcquireOptions<T>
  ): Promise<AdmissionOutcome<T>> {
    if (this.closed) {
      throw new AdmissionError("admission_closed", "Server is shutting down; admission is closed.");
    }
    if (options.signal?.aborted) {
      throw cancelledError();
    }
    if (options.remainingMs <= 0) {
      throw new AdmissionError("admission_timeout", `Request budget exhausted before key "${options.label}" admission.`);
    }
    if (!options.isCurrent()) {
      return Promise.resolve({ status: "stale" });
    }
    const existing = this.queues.get(instance);
    if ((!existing || existing.length === 0) && options.active() < policy.max_in_flight) {
      const value = options.tryReserve();
      return Promise.resolve(value === null ? { status: "stale" } : { status: "acquired", value });
    }
    if (policy.max_pending <= 0 || (existing?.length ?? 0) >= policy.max_pending) {
      throw new AdmissionError(
        "admission_queue_full",
        `Admission queue for key "${options.label}" is full (max_pending ${policy.max_pending}).`
      );
    }
    const waitMs = Math.min(policy.max_wait_ms, options.remainingMs);
    if (waitMs <= 0) {
      throw new AdmissionError(
        "admission_timeout",
        `Timed out waiting for key "${options.label}" admission after ${policy.max_wait_ms}ms.`
      );
    }
    return new Promise<AdmissionOutcome<T>>((resolve, reject) => {
      const queue = existing ?? [];
      const waiter: Waiter<unknown> = {
        active: options.active,
        isCurrent: options.isCurrent,
        tryReserve: () => options.tryReserve(),
        maxInFlight: policy.max_in_flight,
        resolve: (outcome) => resolve(outcome as AdmissionOutcome<T>),
        reject,
        timer: null,
        signal: options.signal,
        onAbort: null,
        settled: false
      };
      const timeout = () => {
        if (waiter.settled) return;
        this.remove(instance, waiter);
        this.finish(waiter);
        reject(new AdmissionError(
          "admission_timeout",
          `Timed out waiting for key "${options.label}" admission after ${waitMs}ms.`
        ));
      };
      waiter.timer = setTimeout(timeout, waitMs);
      if (options.signal) {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          this.remove(instance, waiter);
          this.finish(waiter);
          reject(cancelledError());
        };
        options.signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      queue.push(waiter);
      this.queues.set(instance, queue);
    });
  }

  /** Called when a reservation releases or the instance state changes. */
  notify(instance: object): void {
    if (!this.closed) this.drain(instance);
  }

  /** Wake every waiter so callers re-check config/health after an invalidation. */
  wakeAll(): void {
    if (this.closed) return;
    for (const instance of [...this.queues.keys()]) this.drain(instance);
  }

  pending(instance: object): number {
    return this.queues.get(instance)?.length ?? 0;
  }

  /** Stop admission and reject every queued waiter; active requests keep running. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const queue of this.queues.values()) {
      for (const waiter of queue) {
        if (waiter.settled) continue;
        this.finish(waiter);
        waiter.reject(new AdmissionError("admission_closed", "Server is shutting down; admission is closed."));
      }
    }
    this.queues.clear();
  }

  private drain(instance: object): void {
    const queue = this.queues.get(instance);
    if (!queue) return;
    while (queue.length > 0) {
      const waiter = queue[0];
      if (waiter.settled) {
        queue.shift();
        continue;
      }
      if (!waiter.isCurrent()) {
        queue.shift();
        this.finish(waiter);
        waiter.resolve({ status: "stale" });
        continue;
      }
      if (waiter.active() >= waiter.maxInFlight) break;
      queue.shift();
      this.finish(waiter);
      let value: unknown;
      try {
        value = waiter.tryReserve();
      } catch (error) {
        waiter.reject(error);
        continue;
      }
      if (value === null) waiter.resolve({ status: "stale" });
      else waiter.resolve({ status: "acquired", value });
    }
    if (queue.length === 0) this.queues.delete(instance);
  }

  private remove(instance: object, waiter: Waiter<unknown>): void {
    const queue = this.queues.get(instance);
    if (!queue) return;
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) this.queues.delete(instance);
  }

  private finish(waiter: Waiter<unknown>): void {
    waiter.settled = true;
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.onAbort = null;
    }
  }
}
