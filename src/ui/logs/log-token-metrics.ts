import type { RequestLogEntry } from "../../shared/types.js";
import { hasAdditiveCachedInput, cacheReadInputTokens, cachedInputTotalTokens } from "../../shared/usage-total.js";
export { hasAdditiveCachedInput, cacheReadInputTokens, cachedInputTotalTokens } from "../../shared/usage-total.js";

export function displayTotalTokens(entry: RequestLogEntry): number | null {
  return entry.total_tokens;
}

export function hasTokenDetails(entry: RequestLogEntry): boolean {
  return (
    entry.input_tokens !== null ||
    entry.output_tokens !== null ||
    entry.cached_input_tokens !== null ||
    entry.cached_output_tokens !== null ||
    entry.cache_read_input_tokens !== null ||
    entry.cache_creation_input_tokens !== null ||
    entry.reasoning_tokens !== null ||
    entry.total_tokens !== null
  );
}

export function displayInputTokens(entry: RequestLogEntry): number | null {
  if (entry.input_tokens === null && entry.cache_creation_input_tokens === null) {
    return null;
  }

  return hasAdditiveCachedInput(entry)
    ? (entry.input_tokens ?? 0) + (entry.cache_creation_input_tokens ?? 0)
    : entry.input_tokens;
}

export function cacheCreationInputTokens(entry: RequestLogEntry): number | null {
  // Reported for both dialects. The additive flag decides whether the cache is
  // *added* to the input total — which `displayInputTokens` and the analytics
  // totals each work out for themselves — not whether the upstream told us how
  // much it wrote. Gating here meant a Claude model reached through translation
  // recorded its cache writes and then showed none, while the same model on the
  // native Anthropic route showed them.
  return entry.cache_creation_input_tokens;
}

export function totalInputTokens(entry: RequestLogEntry): number | null {
  if (
    entry.input_tokens === null &&
    entry.cached_input_tokens === null &&
    entry.cache_read_input_tokens === null &&
    entry.cache_creation_input_tokens === null
  ) {
    return null;
  }

  return hasAdditiveCachedInput(entry)
    ? (entry.input_tokens ?? 0) + (cachedInputTotalTokens(entry) ?? 0)
    : entry.input_tokens;
}

export function formatCacheHitRate(entry: RequestLogEntry): string {
  const cachedInputTokens = hasAdditiveCachedInput(entry)
    ? cacheReadInputTokens(entry)
    : entry.cached_input_tokens;
  if (cachedInputTokens === null) {
    return "-";
  }

  const denominator = hasAdditiveCachedInput(entry)
    ? totalInputTokens(entry)
    : entry.input_tokens;
  if (!denominator || !Number.isSafeInteger(denominator)) {
    return "-";
  }

  const rate = Math.min(100, (cachedInputTokens / denominator) * 100);
  return `${formatPercentRate(rate)}%`;
}

export function hasAdditiveCachedOutput(entry: RequestLogEntry): boolean {
  return entry.additive_cached_output_tokens;
}

function formatPercentRate(value: number): string {
  return String(Number(value.toFixed(value >= 99 ? 2 : 1)));
}
