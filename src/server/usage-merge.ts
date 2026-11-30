import { reportedTotal, type TokenUsageMetrics } from "./usage-types.js";
import { effectiveUsageTotal, usageTotalFloor } from "../shared/usage-total.js";
export { usageTotalFloor } from "../shared/usage-total.js";

export function mergeUsage(
  previous: TokenUsageMetrics | null,
  next: TokenUsageMetrics
): TokenUsageMetrics {
  if (!previous) {
    return next;
  }

  const inputTokens = mergeRequestScopedTokens(previous.inputTokens, next.inputTokens);
  const outputTokens = mergeRequestScopedTokens(previous.outputTokens, next.outputTokens);
  const cachedOutputTokens = mergeRequestScopedTokens(previous.cachedOutputTokens, next.cachedOutputTokens);
  const cacheReadInputTokens = mergeCacheReadInputTokens(previous, next);
  const cacheCreationInputTokens = mergeRequestScopedTokens(
    previous.cacheCreationInputTokens,
    next.cacheCreationInputTokens
  );
  const reasoningTokens = mergeRequestScopedTokens(previous.reasoningTokens, next.reasoningTokens);
  const additiveCachedInputTokens = Boolean(next.additiveCachedInputTokens || previous.additiveCachedInputTokens);
  const additiveCachedOutputTokens = Boolean(next.additiveCachedOutputTokens || previous.additiveCachedOutputTokens);
  const cachedInputTokens = additiveCachedInputTokens
    ? sumNullableNumberList([cacheReadInputTokens, cacheCreationInputTokens]) ?? mergeCachedInputTokens(previous, next)
    : mergeCachedInputTokens(previous, next);
  const totalFloor = usageTotalFloor({
    reasoningTokens,
    cacheCreationInputTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cachedOutputTokens,
    additiveCachedInputTokens,
    additiveCachedOutputTokens
  });
  const prior = readReportedTotal(previous);
  const latest = mergeRequestScopedTokens(prior, readReportedTotal(next));
  const explicitTotal = latest !== null && totalFloor !== null && latest < totalFloor && prior !== null && prior >= totalFloor
    ? prior : latest;

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cachedOutputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
    ...usageTotal(explicitTotal, totalFloor),
    additiveCachedInputTokens,
    additiveCachedOutputTokens
  };
}

/**
 * Request-scoped counters are cumulative, so the newest frame wins — except
 * when it reports zero. Some relays append a zero-filled `usage` object to
 * every SSE frame, `message_stop` included, and taking that at face value
 * wipes the totals the final `message_delta` just reported.
 */
function mergeRequestScopedTokens(previous: number | null, next: number | null): number | null {
  if (next === null) {
    return previous;
  }

  if (previous === null) {
    return next;
  }

  return next === 0 && previous > 0 ? previous : next;
}

function mergeCacheReadInputTokens(
  previous: TokenUsageMetrics,
  next: TokenUsageMetrics
): number | null {
  if (next.cacheReadInputTokens === null) {
    return previous.cacheReadInputTokens;
  }

  if (previous.cacheReadInputTokens === null) {
    return next.cacheReadInputTokens;
  }

  const previousNonReadInputTokens = (previous.inputTokens ?? 0) + (previous.cacheCreationInputTokens ?? 0);
  const nextCollapsedInputIntoCache =
    previousNonReadInputTokens > 0 &&
    next.inputTokens === 0 &&
    previous.additiveCachedInputTokens === true &&
    next.additiveCachedInputTokens === true &&
    next.cacheReadInputTokens === previous.cacheReadInputTokens + previousNonReadInputTokens;

  if (nextCollapsedInputIntoCache) {
    return previous.cacheReadInputTokens;
  }

  return next.cacheReadInputTokens === 0 && previous.cacheReadInputTokens > 0
    ? previous.cacheReadInputTokens
    : next.cacheReadInputTokens;
}

function mergeCachedInputTokens(
  previous: TokenUsageMetrics,
  next: TokenUsageMetrics
): number | null {
  if (next.cachedInputTokens === null) {
    return previous.cachedInputTokens;
  }

  if (previous.cachedInputTokens === null) {
    return next.cachedInputTokens;
  }

  const previousInputTokens = previous.inputTokens ?? 0;
  const nextCollapsedInputIntoCache =
    previousInputTokens > 0 &&
    next.inputTokens === 0 &&
    previous.additiveCachedInputTokens === true &&
    next.additiveCachedInputTokens === true &&
    next.cachedInputTokens === previous.cachedInputTokens + previousInputTokens;

  if (nextCollapsedInputIntoCache) {
    return previous.cachedInputTokens;
  }

  return next.cachedInputTokens === 0 && previous.cachedInputTokens > 0
    ? previous.cachedInputTokens
    : next.cachedInputTokens;
}

function readReportedTotal(usage: TokenUsageMetrics): number | null {
  return usage[reportedTotal] === undefined ? usage.totalTokens : usage[reportedTotal];
}

export function usageTotal(reported: number | null, floor: number | null) {
  const totalTokens = effectiveUsageTotal(reported, floor);
  return reported === totalTokens ? { totalTokens } : { totalTokens, [reportedTotal]: reported };
}

export function sumNullableNumberList(values: Array<number | null>): number | null {
  if (values.every((value) => value === null)) {
    return null;
  }

  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}
