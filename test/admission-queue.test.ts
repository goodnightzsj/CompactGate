import { afterEach, describe, expect, it, vi } from "vitest";
import { AdmissionGate } from "../src/server/admission-queue.js";
import { UpstreamRequestError } from "../src/server/upstream-client-shared.js";
import type { KeyAdmissionPolicy } from "../src/shared/types.js";

function policy(overrides: Partial<KeyAdmissionPolicy> = {}): KeyAdmissionPolicy {
  return { max_in_flight: 1, max_pending: 2, max_wait_ms: 1_000, ...overrides };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("AdmissionGate", () => {
  it("admits up to max_in_flight immediately and queues the rest FIFO", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 0 };
    const acquire = (label: string) => gate.acquire(instance, policy(), {
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => {
        active.count += 1;
        return label;
      },
      remainingMs: 5_000,
      label
    });
    await expect(acquire("first")).resolves.toEqual({ status: "acquired", value: "first" });
    const second = acquire("second");
    const third = acquire("third");
    expect(active.count).toBe(1);
    expect(gate.pending(instance)).toBe(2);

    active.count -= 1;
    gate.notify(instance);
    await expect(second).resolves.toEqual({ status: "acquired", value: "second" });
    expect(active.count).toBe(1);
    expect(gate.pending(instance)).toBe(1);

    active.count -= 1;
    gate.notify(instance);
    await expect(third).resolves.toEqual({ status: "acquired", value: "third" });
    expect(active.count).toBe(1);
    expect(gate.pending(instance)).toBe(0);
  });

  it("honours max_in_flight greater than one", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 0 };
    const acquire = (label: string) => gate.acquire(instance, policy({ max_in_flight: 2, max_pending: 1 }), {
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => {
        active.count += 1;
        return label;
      },
      remainingMs: 5_000,
      label
    });
    await expect(acquire("one")).resolves.toEqual({ status: "acquired", value: "one" });
    await expect(acquire("two")).resolves.toEqual({ status: "acquired", value: "two" });
    const third = acquire("three");
    expect(gate.pending(instance)).toBe(1);
    active.count -= 1;
    gate.notify(instance);
    await expect(third).resolves.toEqual({ status: "acquired", value: "three" });
    expect(active.count).toBe(2);
  });

  it("rejects when the bounded queue is full", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 1 };
    const options = (label: string) => ({
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => label,
      remainingMs: 5_000,
      label
    });
    const first = gate.acquire(instance, policy({ max_pending: 2 }), options("first"));
    const second = gate.acquire(instance, policy({ max_pending: 2 }), options("second"));
    await expect(gate.acquire(instance, policy({ max_pending: 2 }), options("third")))
      .rejects.toMatchObject({ name: "AdmissionError", code: "admission_queue_full", status: 429 });
    expect(gate.pending(instance)).toBe(2);
    gate.close();
    await expect(first).rejects.toMatchObject({ code: "admission_closed", status: 503 });
    await expect(second).rejects.toMatchObject({ code: "admission_closed", status: 503 });
  });

  it("times out after max_wait_ms or the remaining request budget, whichever is shorter", async () => {
    vi.useFakeTimers();
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 1 };
    const options = (label: string, remainingMs = 5_000) => ({
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => label,
      remainingMs,
      label
    });
    const byPolicy = gate.acquire(instance, policy({ max_pending: 2, max_wait_ms: 1_000 }), options("policy"));
    const byBudget = gate.acquire(instance, policy({ max_pending: 2, max_wait_ms: 10_000 }), options("budget", 250));
    let budgetSettled = false;
    const budgetResult = byBudget.then(
      () => "resolved",
      (error) => {
        budgetSettled = true;
        return error;
      }
    );
    const policyResult = byPolicy.then(() => "resolved", (error) => error);
    await vi.advanceTimersByTimeAsync(249);
    expect(budgetSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await budgetResult).toMatchObject({ code: "admission_timeout", status: 429 });
    await vi.advanceTimersByTimeAsync(750);
    expect(await policyResult).toMatchObject({ code: "admission_timeout", status: 429 });
    expect(gate.pending(instance)).toBe(0);
  });

  it("rejects immediately when the budget is already exhausted or waiting is disabled", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 1 };
    const base = {
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => "x",
      label: "alpha"
    };
    await expect(gate.acquire(instance, policy(), { ...base, remainingMs: 0 }))
      .rejects.toMatchObject({ code: "admission_timeout" });
    await expect(gate.acquire(instance, policy({ max_pending: 0 }), { ...base, remainingMs: 1_000 }))
      .rejects.toMatchObject({ code: "admission_queue_full" });
    await expect(gate.acquire(instance, policy({ max_wait_ms: 0 }), { ...base, remainingMs: 1_000 }))
      .rejects.toMatchObject({ code: "admission_timeout" });
  });

  it("removes an aborted waiter and never admits it later", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 1 };
    const controller = new AbortController();
    const waiting = gate.acquire(instance, policy(), {
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => {
        active.count += 1;
        return "aborted";
      },
      signal: controller.signal,
      remainingMs: 5_000,
      label: "alpha"
    });
    expect(gate.pending(instance)).toBe(1);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(UpstreamRequestError);
    await expect(waiting).rejects.toMatchObject({ details: { kind: "client_cancel" } });
    expect(gate.pending(instance)).toBe(0);
    active.count = 0;
    gate.notify(instance);
    expect(active.count).toBe(0);
  });

  it("resolves stale waiters without reserving and lets later waiters proceed", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 1 };
    let firstCurrent = true;
    const stale = gate.acquire(instance, policy(), {
      active: () => active.count,
      isCurrent: () => firstCurrent,
      tryReserve: () => {
        active.count += 1;
        return "stale";
      },
      remainingMs: 5_000,
      label: "alpha"
    });
    const fresh = gate.acquire(instance, policy(), {
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => {
        active.count += 1;
        return "fresh";
      },
      remainingMs: 5_000,
      label: "beta"
    });
    firstCurrent = false;
    active.count = 0;
    gate.notify(instance);
    await expect(stale).resolves.toEqual({ status: "stale" });
    await expect(fresh).resolves.toEqual({ status: "acquired", value: "fresh" });
    expect(active.count).toBe(1);
  });

  it("rejects queued waiters on close, refuses new work, and keeps notify idempotent", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 1 };
    const options = {
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => {
        active.count += 1;
        return "late";
      },
      remainingMs: 5_000,
      label: "alpha"
    };
    const waiting = gate.acquire(instance, policy(), options);
    gate.close();
    await expect(waiting).rejects.toMatchObject({ code: "admission_closed", status: 503 });
    expect(gate.pending(instance)).toBe(0);
    await expect(gate.acquire(instance, policy(), options)).rejects.toMatchObject({ code: "admission_closed" });
    gate.notify(instance);
    gate.notify(instance);
    expect(active.count).toBe(1);
    expect(gate.pending(instance)).toBe(0);
  });

  it("does not let a new caller jump ahead of queued waiters", async () => {
    const gate = new AdmissionGate();
    const instance = {};
    const active = { count: 1 };
    const options = (label: string) => ({
      active: () => active.count,
      isCurrent: () => true,
      tryReserve: () => {
        active.count += 1;
        return label;
      },
      remainingMs: 5_000,
      label
    });
    const queued = gate.acquire(instance, policy({ max_pending: 2 }), options("queued"));
    // Capacity appears without notifying the queue: the next caller must still
    // join behind the existing waiter instead of taking the slot.
    active.count = 0;
    const late = gate.acquire(instance, policy({ max_pending: 2 }), options("late"));
    expect(gate.pending(instance)).toBe(2);
    gate.notify(instance);
    await expect(queued).resolves.toEqual({ status: "acquired", value: "queued" });
    expect(gate.pending(instance)).toBe(1);
    active.count = 0;
    gate.notify(instance);
    await expect(late).resolves.toEqual({ status: "acquired", value: "late" });
  });
});
