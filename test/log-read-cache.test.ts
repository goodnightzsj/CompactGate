import { describe, expect, it } from "vitest";
import { LogReadCache, logReadCacheKey } from "../src/server/log-read-cache.js";

describe("log read cache", () => {
  it("returns cached snapshots and evicts the least recently used entry", () => {
    const cache = new LogReadCache(2);
    cache.set("a", 1, { value: "a" });
    cache.set("b", 1, { value: "b" });
    expect(cache.get("a", 1)).toEqual({ value: "a" });
    cache.set("c", 1, { value: "c" });
    expect(cache.get("b", 1)).toBeUndefined();
    expect(cache.get("a", 1)).toEqual({ value: "a" });
    expect(cache.get("c", 1)).toEqual({ value: "c" });
  });

  it("clears every entry when the database version changes", () => {
    const cache = new LogReadCache();
    cache.set("stats", 2, { requests: 1 });
    expect(cache.get("stats", 2)).toEqual({ requests: 1 });
    expect(cache.get("stats", 3)).toBeUndefined();
    expect(cache.get("stats", 2)).toBeUndefined();
  });

  it("builds canonical keys independent of object key order and undefined fields", () => {
    expect(logReadCacheKey("stats", { from: "a", to: "b", route: "claude" }))
      .toBe(logReadCacheKey("stats", { route: "claude", to: "b", from: "a", scene: undefined }));
    expect(logReadCacheKey("stats", { from: "a", drilldown: { to: "2", from: "1" } }))
      .toBe(logReadCacheKey("stats", { from: "a", drilldown: { from: "1", to: "2" } }));
    expect(logReadCacheKey("stats", { from: "a" })).not.toBe(logReadCacheKey("page", { from: "a" }));
    expect(logReadCacheKey("stats", { from: "a" })).not.toBe(logReadCacheKey("stats", { from: "b" }));
  });
});
