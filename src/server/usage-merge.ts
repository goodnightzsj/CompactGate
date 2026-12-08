import { cacheCreationBreakdown, inputTokenBreakdown, outputTokenBreakdown, reportedTotal, type TokenUsageMetrics } from "./usage-types.js";
import { effectiveUsageTotal, usageTotalFloor } from "../shared/usage-total.js";
export { usageTotalFloor } from "../shared/usage-total.js";

export function mergeUsage(
  previous: TokenUsageMetrics | null,
  next: TokenUsageMetrics
): TokenUsageMetrics {
  if (!previous) {
    return next;
  }
  // Zero-only relay padding cannot turn unknown cache splits into measured zeroes.
  if (next.totalTokens === 0 && previous.totalTokens !== null && previous.totalTokens > 0) {
    return previous;
  }

  const input = mergeInputTokens(previous, next);
  const { inputTokens } = input;
  const reasoningTokens = mergeRequestScopedTokens(previous.reasoningTokens, next.reasoningTokens);
  const output = mergeOutputTokens(previous, next, reasoningTokens);
  const { outputTokens } = output;
  const cachedOutputTokens = mergeRequestScopedTokens(previous.cachedOutputTokens, next.cachedOutputTokens);
  const creation = mergeCacheCreation(previous, next);
  const { cacheCreationInputTokens } = creation;
  // A write-bearing frame identifies the dialect; a sparse read alias cannot override it.
  const cacheWriteFrames = [previous, next].filter(usage => usage.cacheCreationInputTokens !== null);
  const additiveCachedInputTokens = (cacheWriteFrames.length ? cacheWriteFrames : [previous, next])
    .some(usage => usage.additiveCachedInputTokens === true);
  const cacheReadInputTokens = mergeCacheReadInputTokens(previous, next, additiveCachedInputTokens);
  const additiveCachedOutputTokens = Boolean(next.additiveCachedOutputTokens || previous.additiveCachedOutputTokens);
  const cachedInputTokens = additiveCachedInputTokens && cacheCreationInputTokens !== null
    ? cacheReadInputTokens !== null ? cacheReadInputTokens + cacheCreationInputTokens
      : Math.max(mergeCachedInputTokens(previous, next) ?? 0, cacheCreationInputTokens)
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
    ...input,
    ...output,
    cachedInputTokens,
    cachedOutputTokens,
    cacheReadInputTokens,
    ...creation,
    reasoningTokens,
    ...usageTotal(explicitTotal, totalFloor),
    additiveCachedInputTokens,
    additiveCachedOutputTokens
  };
}

function mergeOutputTokens(previous: TokenUsageMetrics, next: TokenUsageMetrics, reasoningTokens: number | null) {
  const before = previous[outputTokenBreakdown];
  const after = next[outputTokenBreakdown];
  if (!before && !after) return { outputTokens: mergeRequestScopedTokens(previous.outputTokens, next.outputTokens) };
  const beforeAggregate = before ? before.aggregate : previous.outputTokens;
  const afterAggregate = after ? after.aggregate : next.outputTokens;
  let aggregate = mergeRequestScopedTokens(beforeAggregate, afterAggregate);
  if (afterAggregate === 0 && (previous.outputTokens ?? 0) > 0) aggregate = beforeAggregate;
  else if (afterAggregate === null && beforeAggregate === 0 && (next.outputTokens ?? 0) > 0) aggregate = null;
  let candidates = mergeRequestScopedTokens(before?.candidates ?? null, after?.candidates ?? null);
  // A newer complete count supersedes old candidates, including on later thinking-only frames.
  if ((afterAggregate ?? 0) > 0 && after?.candidates == null) candidates = null;
  else if (after?.candidates === 0 && (previous.outputTokens ?? 0) > 0) candidates = before?.candidates ?? null;
  return {
    outputTokens: candidates !== null && reasoningTokens !== null ? candidates + reasoningTokens : aggregate ?? candidates,
    [outputTokenBreakdown]: { aggregate, candidates }
  };
}

function mergeInputTokens(previous: TokenUsageMetrics, next: TokenUsageMetrics) {
  const before = previous[inputTokenBreakdown];
  const after = next[inputTokenBreakdown];
  if (!before && !after) return { inputTokens: mergeRequestScopedTokens(previous.inputTokens, next.inputTokens) };
  const beforeAggregate = before ? before.aggregate : previous.inputTokens;
  const afterAggregate = after ? after.aggregate : next.inputTokens;
  let aggregate = mergeRequestScopedTokens(beforeAggregate, afterAggregate);
  // A later partial counter cannot replace an explicit total; zero padding still yields to measured input.
  if (afterAggregate === 0 && (previous.inputTokens ?? 0) > 0) aggregate = beforeAggregate;
  else if (afterAggregate === null && beforeAggregate === 0 && (next.inputTokens ?? 0) > 0) aggregate = null;
  const hit = mergeRequestScopedTokens(before?.hit ?? null, after?.hit ?? null);
  const miss = mergeRequestScopedTokens(before?.miss ?? null, after?.miss ?? null);
  return {
    inputTokens: aggregate ?? sumNullableNumberList([hit, miss]),
    [inputTokenBreakdown]: { aggregate, hit, miss }
  };
}

function mergeCacheCreation(previous: TokenUsageMetrics, next: TokenUsageMetrics) {
  const before = previous[cacheCreationBreakdown];
  const after = next[cacheCreationBreakdown];
  if (!before && !after) return {
    cacheCreationInputTokens: mergeRequestScopedTokens(previous.cacheCreationInputTokens, next.cacheCreationInputTokens)
  };
  const beforeAggregate = before ? before.aggregate : previous.cacheCreationInputTokens;
  const afterAggregate = after ? after.aggregate : next.cacheCreationInputTokens;
  let aggregate = mergeRequestScopedTokens(beforeAggregate, afterAggregate);
  // Preserve the usual zero-padding rule without overriding a frame's explicit zero with its own breakdown.
  if (afterAggregate === 0 && (previous.cacheCreationInputTokens ?? 0) > 0) aggregate = beforeAggregate;
  else if (afterAggregate === null && beforeAggregate === 0 && (next.cacheCreationInputTokens ?? 0) > 0) aggregate = null;
  const fiveMinutes = mergeRequestScopedTokens(before?.fiveMinutes ?? null, after?.fiveMinutes ?? null);
  const oneHour = mergeRequestScopedTokens(before?.oneHour ?? null, after?.oneHour ?? null);
  const buckets = sumNullableNumberList([fiveMinutes, oneHour]);
  // A partial breakdown cannot replace an aggregate.
  return {
    cacheCreationInputTokens: aggregate ?? buckets,
    [cacheCreationBreakdown]: { aggregate, fiveMinutes, oneHour }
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
  next: TokenUsageMetrics,
  additive: boolean
): number | null {
  if (next.cacheReadInputTokens === null) {
    // In the inclusive dialect cachedInputTokens is the read counter, not read + write.
    if (!additive && previous.cacheReadInputTokens !== null) {
      return mergeRequestScopedTokens(previous.cacheReadInputTokens, next.cachedInputTokens);
    }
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

  // One known cache component is only a lower bound, not a replacement aggregate.
  if (next.additiveCachedInputTokens && (next.cacheReadInputTokens === null || next.cacheCreationInputTokens === null) &&
    next.cachedInputTokens === sumNullableNumberList([next.cacheReadInputTokens, next.cacheCreationInputTokens])) {
    return Math.max(previous.cachedInputTokens, next.cachedInputTokens);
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
