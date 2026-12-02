import type { TokenUsageMetrics } from "./usage-types.js";
import {
  isRecord,
  readFirstNumber,
  readNestedNumber,
  readNumber
} from "./usage-utils.js";
import {
  sumNullableNumberList,
  usageTotal,
  usageTotalFloor
} from "./usage-merge.js";

export function extractUsageFromJsonText(text: string): TokenUsageMetrics | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    const usage = findUsageRecord(parsed);
    return usage ? normalizeUsageRecord(usage) : null;
  } catch {
    return null;
  }
}

export function normalizeUsageRecord(usage: Record<string, unknown>): TokenUsageMetrics {
  const reasoningTokens = readReasoningTokens(usage);
  const inputTokens = readInputTokens(usage);
  const outputTokens = readOutputTokens(usage, reasoningTokens);
  const cacheReadInputTokens = readCacheReadInputTokens(usage);
  // Anthropic-shaped sources only: in that dialect the cache counters are *additive*
  // to input_tokens, which is what `additiveCachedInputTokens` signals downstream.
  const additiveCacheCreationInputTokens = readCacheCreationInputTokens(usage);
  // OpenAI-shaped, and therefore already counted *inside* input_tokens — exactly
  // like `input_tokens_details.cached_tokens`, which feeds the non-additive channel
  // below. Cache writes were only ever looked for at the root, which is not where
  // anthropicUsageToResponses puts them, so a translated Anthropic response reported
  // its cache reads and never its cache writes. It has to be reported without
  // joining the additive sum: doing both told the analytics layer to add the cache
  // on top of a total that already contained it, inflating input by the cache size
  // and collapsing the hit rate.
  const nestedCacheWriteTokens = readNestedNumber(usage.input_tokens_details, "cache_write_tokens");
  const cacheCreationInputTokens = additiveCacheCreationInputTokens ?? nestedCacheWriteTokens;
  const additiveCachedInputTokens = sumNullableNumberList([
    cacheReadInputTokens,
    additiveCacheCreationInputTokens
  ]);
  const additiveCachedOutputTokens = readFirstNumber(usage, [
    "cache_read_output_tokens",
    "cache_read_output",
    "output_cache_read_tokens"
  ]);
  const cachedInputTokens =
    // A relay may repeat the cache read as an OpenAI alias; it is not the read+write aggregate.
    (cacheReadInputTokens !== null && additiveCacheCreationInputTokens !== null ? cacheReadInputTokens + additiveCacheCreationInputTokens : null) ??
    readNestedNumber(usage.input_tokens_details, "cached_tokens") ??
    readNestedNumber(usage.prompt_tokens_details, "cached_tokens") ??
    readNestedNumber(usage.inputTokensDetails, "cachedTokens") ??
    readNestedNumber(usage.promptTokensDetails, "cachedTokens") ??
    readFirstNumber(usage, [
      "prompt_cache_hit_tokens",
      "cachedContentTokenCount",
      "cached_content_token_count",
      "cached_input_tokens",
      "cached_tokens"
    ]) ??
    readNumber(usage.cached_tokens) ??
    additiveCachedInputTokens;
  const cachedOutputTokens =
    readNestedNumber(usage.output_tokens_details, "cached_tokens") ??
    readNestedNumber(usage.completion_tokens_details, "cached_tokens") ??
    readNestedNumber(usage.outputTokensDetails, "cachedTokens") ??
    readNestedNumber(usage.completionTokensDetails, "cachedTokens") ??
    readFirstNumber(usage, [
      "completion_cache_hit_tokens",
      "cached_output_tokens"
    ]) ??
    additiveCachedOutputTokens;
  // Nested writes identify inclusive input unless an additive write counter is also present.
  const inputCacheIsAdditive = additiveCacheCreationInputTokens !== null ||
    cacheReadInputTokens !== null && nestedCacheWriteTokens === null;
  const outputCacheIsAdditive = additiveCachedOutputTokens !== null;
  const totalFloor = usageTotalFloor({
    reasoningTokens,
    cacheCreationInputTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cachedOutputTokens,
    additiveCachedInputTokens: inputCacheIsAdditive,
    additiveCachedOutputTokens: outputCacheIsAdditive
  });
  const explicitTotal = readFirstNumber(usage, ["total_tokens", "totalTokens", "totalTokenCount"]);

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cachedOutputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
    ...usageTotal(explicitTotal, totalFloor),
    additiveCachedInputTokens: inputCacheIsAdditive,
    additiveCachedOutputTokens: outputCacheIsAdditive
  };
}

function readInputTokens(usage: Record<string, unknown>): number | null {
  const direct = readFirstNumber(usage, [
    "input_tokens",
    "prompt_tokens",
    "inputTokens",
    "promptTokens",
    "promptTokenCount"
  ]);
  if (direct !== null) {
    return direct;
  }

  return sumNullableNumberList([
    readFirstNumber(usage, ["prompt_cache_hit_tokens", "cachedContentTokenCount", "cached_content_token_count"]),
    readFirstNumber(usage, ["prompt_cache_miss_tokens", "prompt_cache_miss_input_tokens"])
  ]);
}

function readOutputTokens(usage: Record<string, unknown>, reasoningTokens: number | null): number | null {
  const candidateTokens = readFirstNumber(usage, ["candidatesTokenCount", "candidate_tokens"]);
  if (candidateTokens !== null && reasoningTokens !== null) {
    return candidateTokens + reasoningTokens;
  }

  return readFirstNumber(usage, [
    "output_tokens",
    "completion_tokens",
    "outputTokens",
    "completionTokens",
    "candidatesTokenCount"
  ]);
}

function readCacheReadInputTokens(usage: Record<string, unknown>): number | null {
  return readFirstNumber(usage, [
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cacheReadInputTokens",
    "cacheReadTokens",
    "input_cache_read_tokens"
  ]);
}

/**
 * The aggregate field is the total written to cache; the per-TTL fields are
 * its breakdown, not additional tokens. Read the aggregate when it is there
 * and only add the TTL buckets up when it is missing.
 */
export function readCacheCreationInputTokens(usage: Record<string, unknown>): number | null {
  const aggregate = readFirstNumber(usage, [
    "cache_creation_input_tokens",
    "cache_creation_tokens",
    "cache_write_tokens",
    "cacheCreationInputTokens",
    "cacheCreationTokens",
    "cacheWriteTokens",
    "input_cache_creation_tokens"
  ]);
  if (aggregate !== null) {
    return aggregate;
  }

  return sumNullableNumberList([
    readFirstNumber(usage, ["cache_creation_5m_tokens", "cache_creation_5m_input_tokens"]),
    readFirstNumber(usage, ["cache_creation_1h_tokens", "cache_creation_1h_input_tokens"])
  ]) ?? readAnthropicCacheCreationInputTokens(usage.cache_creation);
}

/**
 * Sum the per-TTL cache-creation buckets. The two spellings of each bucket are
 * aliases, so first-match-wins within a bucket and only the distinct TTLs add
 * up — matching {@link readCacheCreationInputTokens}, which learned the same
 * lesson from double counting the aggregate against its own breakdown.
 */
function readAnthropicCacheCreationInputTokens(value: unknown): number | null {
  if (!isRecord(value)) {
    return null;
  }

  return sumNullableNumberList([
    readNumber(value.ephemeral_5m_input_tokens) ?? readNumber(value.ephemeral5mInputTokens),
    readNumber(value.ephemeral_1h_input_tokens) ?? readNumber(value.ephemeral1hInputTokens)
  ]);
}

function readReasoningTokens(usage: Record<string, unknown>): number | null {
  return readNestedNumber(usage.output_tokens_details, "reasoning_tokens") ??
    readNestedNumber(usage.completion_tokens_details, "reasoning_tokens") ??
    readNestedNumber(usage.output_tokens_details, "thinking_tokens") ??
    readNestedNumber(usage.completion_tokens_details, "thinking_tokens") ??
    readNestedNumber(usage.outputTokensDetails, "reasoningTokens") ??
    readNestedNumber(usage.completionTokensDetails, "reasoningTokens") ??
    readNestedNumber(usage.outputTokensDetails, "thinkingTokens") ??
    readNestedNumber(usage.completionTokensDetails, "thinkingTokens") ??
    readFirstNumber(usage, [
      "reasoning_output_tokens",
      "reasoning_tokens",
      "reasoningTokens",
      "thinking_tokens",
      "thinkingTokens",
      "thoughtsTokenCount",
      "thoughtTokens"
    ]);
}

export function findUsageRecord(value: unknown, depth = 0): Record<string, unknown> | null {
  if (!isRecord(value) || depth > 4) {
    return null;
  }

  // Protocol envelopes own usage; relay padding at the event root does not.
  for (const key of ["response", "message"]) {
    const found = findUsageRecord(value[key], depth + 1);
    if (found) return found;
  }

  if (isRecord(value.usage)) {
    return value.usage;
  }

  if (isRecord(value.usageMetadata)) {
    return value.usageMetadata;
  }

  if (depth === 0 && looksLikeUsageRecord(value)) {
    return value;
  }

  return null;
}

function looksLikeUsageRecord(value: Record<string, unknown>): boolean {
  return [
    "input_tokens",
    "prompt_tokens",
    "output_tokens",
    "completion_tokens",
    "total_tokens",
    "inputTokens",
    "promptTokens",
    "outputTokens",
    "completionTokens",
    "totalTokens",
    "promptTokenCount",
    "candidatesTokenCount",
    "totalTokenCount",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "prompt_cache_hit_tokens",
    "cachedContentTokenCount",
    "thoughtsTokenCount"
  ].some((key) => Object.hasOwn(value, key));
}
