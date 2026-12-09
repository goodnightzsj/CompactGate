import type { RequestLogEntry } from "./types.js";

type LogUsage = Pick<RequestLogEntry, "input_tokens" | "output_tokens" | "cached_input_tokens" |
  "cached_output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens" | "reasoning_tokens" |
  "total_tokens" | "additive_cached_input_tokens" | "additive_cached_output_tokens">;

export interface UsageFloorParts {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  cachedOutputTokens: number | null;
  cacheCreationInputTokens: number | null;
  reasoningTokens: number | null;
  additiveCachedInputTokens?: boolean;
  additiveCachedOutputTokens?: boolean;
}

export function effectiveUsageTotal(reported: number | null, floor: number | null): number | null {
  return reported === null ? floor : Math.max(reported, floor ?? 0);
}

export function usageTotalFloor(usage: UsageFloorParts): number | null {
  if (
    usage.inputTokens === null &&
    usage.outputTokens === null &&
    usage.cachedInputTokens === null &&
    usage.cachedOutputTokens === null && usage.reasoningTokens === null && usage.cacheCreationInputTokens === null
  ) {
    return null;
  }

  const cachedInput = usage.cachedInputTokens ?? 0;
  const input = usage.additiveCachedInputTokens ? (usage.inputTokens ?? 0) + cachedInput
    : Math.max(usage.inputTokens ?? 0, cachedInput + (usage.cacheCreationInputTokens ?? 0));
  const cachedOutput = usage.cachedOutputTokens ?? 0;
  const output = usage.additiveCachedOutputTokens ? (usage.outputTokens ?? 0) + cachedOutput
    : Math.max(usage.outputTokens ?? 0, cachedOutput);
  return input + Math.max(output, usage.reasoningTokens ?? 0);
}

export function hasAdditiveCachedInput(entry: LogUsage): boolean {
  return entry.additive_cached_input_tokens ||
    (
      entry.cached_input_tokens !== null &&
      entry.input_tokens !== null &&
      entry.cached_input_tokens > entry.input_tokens
    );
}

export function cacheReadInputTokens(entry: LogUsage): number | null {
  if (entry.cache_read_input_tokens !== null) {
    return entry.cache_read_input_tokens;
  }

  if (entry.cached_input_tokens === null) {
    return null;
  }

  if (!hasAdditiveCachedInput(entry)) {
    return entry.cached_input_tokens;
  }

  return Math.max(0, entry.cached_input_tokens - (entry.cache_creation_input_tokens ?? 0));
}

export function cachedInputTotalTokens(entry: LogUsage): number | null {
  if (entry.cached_input_tokens !== null && !hasAdditiveCachedInput(entry)) {
    return entry.cached_input_tokens;
  }

  const cacheReadTokens = cacheReadInputTokens(entry);
  const cacheCreationTokens = entry.cache_creation_input_tokens;
  if (cacheReadTokens === null && cacheCreationTokens === null) {
    return null;
  }

  const splitTotal = (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
  // A partial split is only a lower bound on an already known aggregate.
  return entry.cache_read_input_tokens === null || cacheCreationTokens === null
    ? Math.max(entry.cached_input_tokens ?? 0, splitTotal)
    : splitTotal;
}

/** Old rows can store the read-only alias as their additive aggregate; use the recorded split. */
export function effectiveLogTotal(entry: LogUsage): number | null {
  const additive = hasAdditiveCachedInput(entry);
  return effectiveUsageTotal(entry.total_tokens, usageTotalFloor({
    inputTokens: entry.input_tokens, outputTokens: entry.output_tokens,
    cachedInputTokens: additive ? cachedInputTotalTokens(entry) : cacheReadInputTokens(entry),
    cachedOutputTokens: entry.cached_output_tokens, reasoningTokens: entry.reasoning_tokens,
    cacheCreationInputTokens: entry.cache_creation_input_tokens,
    additiveCachedInputTokens: additive, additiveCachedOutputTokens: entry.additive_cached_output_tokens
  }));
}
