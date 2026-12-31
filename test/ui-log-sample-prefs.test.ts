import { describe, expect, it } from "vitest";
import {
  LOG_SAMPLE_PREFS_STORAGE_KEY,
  readLogSamplePreferences,
  writeLogSamplePreferences
} from "../src/ui/logs/log-sample-prefs.js";

function memoryStorage(initial?: string) {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set(LOG_SAMPLE_PREFS_STORAGE_KEY, initial);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }
  };
}

describe("log sample preferences", () => {
  it("defaults to identity grouping and call-count order", () => {
    expect(readLogSamplePreferences(memoryStorage())).toEqual({ dimension: "identity", order: "calls" });
    expect(readLogSamplePreferences(null)).toEqual({ dimension: "identity", order: "calls" });
  });

  it("round-trips valid preferences", () => {
    const storage = memoryStorage();
    expect(writeLogSamplePreferences({ dimension: "endpoint", order: "failures" }, storage)).toBe(true);
    expect(readLogSamplePreferences(storage)).toEqual({ dimension: "endpoint", order: "failures" });
  });

  it("accepts the model, profile, credential, error-summary, scene and search-recovery dimensions", () => {
    for (const dimension of ["model", "profile", "credential", "errorSummary", "scene", "searchRecovery"] as const) {
      const storage = memoryStorage();
      expect(writeLogSamplePreferences({ dimension, order: "calls" }, storage)).toBe(true);
      expect(readLogSamplePreferences(storage)).toEqual({ dimension, order: "calls" });
    }
  });

  it("falls back per field for invalid values and malformed JSON", () => {
    expect(readLogSamplePreferences(memoryStorage(JSON.stringify({ dimension: "bogus", order: "duration" }))))
      .toEqual({ dimension: "identity", order: "duration" });
    expect(readLogSamplePreferences(memoryStorage(JSON.stringify({ dimension: "outcome", order: "bogus" }))))
      .toEqual({ dimension: "outcome", order: "calls" });
    expect(readLogSamplePreferences(memoryStorage("{not json"))).toEqual({ dimension: "identity", order: "calls" });
  });

  it("reports storage write failures", () => {
    expect(writeLogSamplePreferences({ dimension: "endpoint", order: "calls" }, {
      getItem: () => null,
      setItem: () => { throw new Error("quota"); }
    })).toBe(false);
  });
});
