import { expect, it } from "vitest";
import { CompactionBridgeStore } from "../src/server/compaction-bridge.js";

const MiB = 1024 * 1024;
const input = (id: number) => ({ upstream: new URL("http://127.0.0.1:1/v1/responses/compact"), authorization: null,
  body: Buffer.from(JSON.stringify({ input: String(id) })) });
const response = (body: Buffer) => ({ status: 200, responseBody: body, responseHeaders: { "content-type": "application/json" },
  compactResponseNormalized: false, compactResponseNormalizeReason: null, compactResponseSyntheticSource: null, firstTokenMs: 1 });

it("bounds retained compact response bodies to 64 MiB before the count limit", () => {
  const store = new CompactionBridgeStore();
  const body = Buffer.alloc(MiB, 65);
  const started = performance.now();
  for (let id = 0; id < 128; id++) store.storeCompactDedupeResponse(input(id), response(body));
  const insertMs = performance.now() - started;
  let retainedBytes = 0;
  for (let id = 0; id < 128; id++) retainedBytes += store.getCachedCompactResponse(input(id))?.responseBody.byteLength ?? 0;
  process.stdout.write(JSON.stringify({ entriesSubmitted: 128, responseBytes: body.length, retainedBytes, insertMs }) + "\n");
  expect(retainedBytes).toBe(64 * MiB);
  expect(store.getCachedCompactResponse(input(63))).toBeNull();
  expect(store.getCachedCompactResponse(input(64))?.responseBody.equals(body)).toBe(true);
});

it("accounts for replacement and expiry while keeping returned buffers independent", () => {
  let now = 0;
  const store = new CompactionBridgeStore({ now: () => now });
  const body = Buffer.alloc(32 * MiB, 65);
  store.storeCompactDedupeResponse(input(0), response(body));
  store.storeCompactDedupeResponse(input(1), response(body));
  store.storeCompactDedupeResponse(input(0), response(Buffer.from("small")));
  store.storeCompactDedupeResponse(input(2), response(Buffer.alloc(MiB, 66)));
  expect(store.getCachedCompactResponse(input(1))?.responseBody.byteLength).toBe(32 * MiB);
  const cached = store.getCachedCompactResponse(input(0))!;
  cached.responseBody.fill(0);
  expect(store.getCachedCompactResponse(input(0))?.responseBody.toString()).toBe("small");
  now = 120_001;
  store.storeCompactDedupeResponse(input(3), response(body));
  store.storeCompactDedupeResponse(input(4), response(body));
  expect(store.getCachedCompactResponse(input(0)) === null).toBe(true);
  expect(store.getCachedCompactResponse(input(3))?.responseBody.byteLength).toBe(32 * MiB);
  expect(store.getCachedCompactResponse(input(4))?.responseBody.byteLength).toBe(32 * MiB);
});

it("skips a single oversized response and invalidates its older cached value", () => {
  const store = new CompactionBridgeStore();
  store.storeCompactDedupeResponse(input(0), response(Buffer.from("old")));
  store.storeCompactDedupeResponse(input(1), response(Buffer.from("keep")));
  store.storeCompactDedupeResponse(input(0), response(Buffer.alloc(64 * MiB + 1)));
  expect(store.getCachedCompactResponse(input(0)) === null).toBe(true);
  expect(store.getCachedCompactResponse(input(1))?.responseBody.toString()).toBe("keep");
});
