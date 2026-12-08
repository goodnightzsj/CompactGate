import { describe, expect, it } from "vitest";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { reportedTotal } from "../src/server/usage-types.js";
import { usageTotalFloor } from "../src/shared/usage-total.js";
import { sumRoundUsage } from "../src/server/web-search-fallback.js";

const additive = normalizeUsageRecord({ input_tokens: 4, output_tokens: 3, total_tokens: 15,
  cache_read_input_tokens: 6, cache_creation_input_tokens: 2 });
const inclusive = normalizeUsageRecord({ input_tokens: 12, output_tokens: 3, total_tokens: 15,
  input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 } });

describe("search round cache accounting", () => {
  it.each([false, true])("combines input cache shapes without counting reads or writes twice (reverse=%s)", reverse => {
    const rounds = reverse ? [inclusive, additive] : [additive, inclusive];
    const sum = sumRoundUsage(rounds[0], rounds[1]);
    expect(sum).toMatchObject({ inputTokens: 24, outputTokens: 6, cachedInputTokens: 12,
      cacheCreationInputTokens: 4, cacheReadInputTokens: null, totalTokens: 30, additiveCachedInputTokens: false });
    expect(usageTotalFloor(sum)).toBe(30);
    const continued = sumRoundUsage(sum, additive);
    expect(continued).toMatchObject({ inputTokens: 36, cachedInputTokens: 18, totalTokens: 45, additiveCachedInputTokens: false });
    expect(usageTotalFloor(continued)).toBe(45);
  });

  it.each([false, true])("combines output cache shapes without adding inclusive cache twice (reverse=%s)", reverse => {
    const freshOutput = normalizeUsageRecord({ input_tokens: 4, output_tokens: 3, cache_read_output_tokens: 2 });
    const fullOutput = normalizeUsageRecord({ input_tokens: 4, output_tokens: 5, output_tokens_details: { cached_tokens: 2 } });
    const sum = reverse ? sumRoundUsage(fullOutput, freshOutput) : sumRoundUsage(freshOutput, fullOutput);
    expect(sum).toMatchObject({ inputTokens: 8, outputTokens: 10, cachedOutputTokens: 4,
      totalTokens: 18, additiveCachedOutputTokens: false });
    expect(usageTotalFloor(sum)).toBe(18);
  });

  it("keeps absent counters unknown when normalizing mixed rounds", () => {
    const partial = normalizeUsageRecord({ output_tokens: 3, cache_creation_input_tokens: 2 });
    const sum = sumRoundUsage(partial, inclusive);
    expect(sum).toMatchObject({ inputTokens: null, outputTokens: 6, cachedInputTokens: null,
      cacheReadInputTokens: null, cacheCreationInputTokens: 4, additiveCachedInputTokens: false });
    expect(sum[reportedTotal]).toBeNull();
    const missingRound = sumRoundUsage(sum, normalizeUsageRecord({}));
    expect(missingRound).toMatchObject({ inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null });
  });

  it.each([additive, inclusive])("retains the original cache semantics when both rounds agree", usage => {
    const sum = sumRoundUsage(usage, usage);
    expect(sum.inputTokens).toBe(usage.inputTokens! * 2);
    expect(sum.cachedInputTokens).toBe(usage.cachedInputTokens! * 2);
    expect(sum.additiveCachedInputTokens).toBe(usage.additiveCachedInputTokens);
    expect(sum.totalTokens).toBe(30);
    expect(usageTotalFloor(sum)).toBe(30);
  });

  it("retains reported totals above the observable counters", () => {
    const sum = sumRoundUsage({ ...additive, totalTokens: 25 }, inclusive);
    expect(sum.totalTokens).toBe(40);
    expect(sum[reportedTotal]).toBe(40);
    expect(usageTotalFloor(sum)).toBe(30);
  });
});
