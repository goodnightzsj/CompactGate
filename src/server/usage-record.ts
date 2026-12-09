import { cacheCreationBreakdown, inputTokenBreakdown, outputTokenBreakdown, type TokenUsageMetrics } from "./usage-types.js";
import {
  isRecord,
  readFirstNumber,
  readNestedNumber
} from "./usage-utils.js";
import {
  sumNullableNumberList,
  usageTotal,
  usageTotalFloor
} from "./usage-merge.js";

const INPUT_FIELDS = ["input_tokens", "prompt_tokens", "inputTokens", "promptTokens", "promptTokenCount"];
const INPUT_HIT_FIELDS = ["prompt_cache_hit_tokens", "cachedContentTokenCount", "cached_content_token_count"];
const INPUT_MISS_FIELDS = ["prompt_cache_miss_tokens", "prompt_cache_miss_input_tokens"];
const OUTPUT_FIELDS = ["output_tokens", "completion_tokens", "outputTokens", "completionTokens"];
const TOTAL_FIELDS = ["total_tokens", "totalTokens", "totalTokenCount"];
const CACHE_READ_INPUT_FIELDS = [
  "cache_read_input_tokens", "cache_read_tokens", "cacheReadInputTokens", "cacheReadTokens", "input_cache_read_tokens"
];
const CACHE_CREATION_INPUT_FIELDS = [
  "cache_creation_input_tokens", "cache_creation_tokens", "cache_write_tokens", "cacheCreationInputTokens",
  "cacheCreationTokens", "cacheWriteTokens", "input_cache_creation_tokens"
];
const CACHE_CREATION_5M_FIELDS = ["cache_creation_5m_tokens", "cache_creation_5m_input_tokens"];
const CACHE_CREATION_1H_FIELDS = ["cache_creation_1h_tokens", "cache_creation_1h_input_tokens"];
export const CACHE_CREATION_5M_DETAILS = ["ephemeral_5m_input_tokens", "ephemeral5mInputTokens"];
export const CACHE_CREATION_1H_DETAILS = ["ephemeral_1h_input_tokens", "ephemeral1hInputTokens"];
export const CANDIDATE_OUTPUT_FIELDS = ["candidatesTokenCount", "candidate_tokens"];

// Wire normalization must remove the same additive aliases that this parser recognizes.
export const ADDITIVE_INPUT_CACHE_FIELDS = [
  ...CACHE_READ_INPUT_FIELDS, ...CACHE_CREATION_INPUT_FIELDS, ...CACHE_CREATION_5M_FIELDS, ...CACHE_CREATION_1H_FIELDS, "cache_creation"
];
export const ADDITIVE_OUTPUT_CACHE_FIELDS = ["cache_read_output_tokens", "cache_read_output", "output_cache_read_tokens"];
export const CACHED_INPUT_FIELDS = [
  ...INPUT_HIT_FIELDS, "cached_input_tokens", "cached_tokens"
];
export const CACHED_INPUT_DETAILS = [
  ["input_tokens_details", "cached_tokens"], ["prompt_tokens_details", "cached_tokens"],
  ["inputTokensDetails", "cachedTokens"], ["promptTokensDetails", "cachedTokens"]
];
export const CACHED_OUTPUT_FIELDS = ["completion_cache_hit_tokens", "cached_output_tokens"];
export const CACHED_OUTPUT_DETAILS = [
  ["output_tokens_details", "cached_tokens"], ["completion_tokens_details", "cached_tokens"],
  ["outputTokensDetails", "cachedTokens"], ["completionTokensDetails", "cachedTokens"]
];
export const REASONING_FIELDS = [
  "reasoning_output_tokens", "reasoning_tokens", "reasoningTokens", "thinking_tokens", "thinkingTokens", "thoughtsTokenCount", "thoughtTokens"
];
export const REASONING_DETAILS = [
  ["output_tokens_details", "reasoning_tokens"], ["completion_tokens_details", "reasoning_tokens"],
  ["output_tokens_details", "thinking_tokens"], ["completion_tokens_details", "thinking_tokens"],
  ["outputTokensDetails", "reasoningTokens"], ["completionTokensDetails", "reasoningTokens"],
  ["outputTokensDetails", "thinkingTokens"], ["completionTokensDetails", "thinkingTokens"]
];
const ROOT_USAGE_FIELDS = new Set([
  ...INPUT_FIELDS, ...INPUT_MISS_FIELDS, ...OUTPUT_FIELDS, ...TOTAL_FIELDS, ...CANDIDATE_OUTPUT_FIELDS,
  ...ADDITIVE_INPUT_CACHE_FIELDS, ...ADDITIVE_OUTPUT_CACHE_FIELDS,
  ...CACHED_INPUT_FIELDS, ...CACHED_OUTPUT_FIELDS, ...REASONING_FIELDS,
  ...[...CACHED_INPUT_DETAILS, ...CACHED_OUTPUT_DETAILS, ...REASONING_DETAILS].map(([field]) => field)
]);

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
  const input = readInputBreakdown(usage);
  const inputTokens = input.aggregate ?? sumNullableNumberList([input.hit, input.miss]);
  const output = readOutputBreakdown(usage);
  const outputTokens = output.candidates !== null && reasoningTokens !== null
    ? output.candidates + reasoningTokens : output.aggregate ?? output.candidates;
  const cacheReadInputTokens = readFirstNumber(usage, CACHE_READ_INPUT_FIELDS);
  // Anthropic-shaped sources only: in that dialect the cache counters are *additive*
  // to input_tokens, which is what `additiveCachedInputTokens` signals downstream.
  const creation = readCacheCreationBreakdown(usage);
  const additiveCacheCreationInputTokens = creation.aggregate ?? sumNullableNumberList([creation.fiveMinutes, creation.oneHour]);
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
  const additiveCachedOutputTokens = readFirstNumber(usage, ADDITIVE_OUTPUT_CACHE_FIELDS);
  const cachedInputTokens =
    // A relay may repeat the cache read as an OpenAI alias; it is not the read+write aggregate.
    (cacheReadInputTokens !== null && additiveCacheCreationInputTokens !== null ? cacheReadInputTokens + additiveCacheCreationInputTokens : null) ??
    CACHED_INPUT_DETAILS.map(([field, key]) => readNestedNumber(usage[field], key)).find(value => value !== null) ??
    readFirstNumber(usage, CACHED_INPUT_FIELDS) ??
    additiveCachedInputTokens;
  const cachedOutputTokens =
    CACHED_OUTPUT_DETAILS.map(([field, key]) => readNestedNumber(usage[field], key)).find(value => value !== null) ??
    readFirstNumber(usage, CACHED_OUTPUT_FIELDS) ??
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
  const explicitTotal = readFirstNumber(usage, TOTAL_FIELDS);

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cachedOutputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
    ...(input.hit !== null || input.miss !== null ? { [inputTokenBreakdown]: input } : {}),
    ...(output.candidates !== null ? { [outputTokenBreakdown]: output } : {}),
    ...(creation.fiveMinutes !== null || creation.oneHour !== null ? { [cacheCreationBreakdown]: creation } : {}),
    ...usageTotal(explicitTotal, totalFloor),
    additiveCachedInputTokens: inputCacheIsAdditive,
    additiveCachedOutputTokens: outputCacheIsAdditive
  };
}

function readInputBreakdown(usage: Record<string, unknown>) {
  return {
    aggregate: readFirstNumber(usage, INPUT_FIELDS),
    hit: readFirstNumber(usage, INPUT_HIT_FIELDS),
    miss: readFirstNumber(usage, INPUT_MISS_FIELDS)
  };
}

function readOutputBreakdown(usage: Record<string, unknown>) {
  const aggregate = readFirstNumber(usage, OUTPUT_FIELDS);
  const candidates = readFirstNumber(usage, CANDIDATE_OUTPUT_FIELDS);
  return {
    aggregate,
    // Relay padding beside a complete count must not retain candidate provenance.
    candidates: (aggregate ?? 0) > 0 && candidates === 0 ? null : candidates
  };
}

function readCacheCreationBreakdown(usage: Record<string, unknown>) {
  const nested = isRecord(usage.cache_creation) ? usage.cache_creation : {};
  return {
    aggregate: readFirstNumber(usage, CACHE_CREATION_INPUT_FIELDS),
    fiveMinutes: readFirstNumber(usage, CACHE_CREATION_5M_FIELDS) ?? readFirstNumber(nested, CACHE_CREATION_5M_DETAILS),
    oneHour: readFirstNumber(usage, CACHE_CREATION_1H_FIELDS) ?? readFirstNumber(nested, CACHE_CREATION_1H_DETAILS)
  };
}

function readReasoningTokens(usage: Record<string, unknown>): number | null {
  return REASONING_DETAILS.map(([field, key]) => readNestedNumber(usage[field], key)).find(value => value !== null) ??
    readFirstNumber(usage, REASONING_FIELDS);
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

  if (depth === 0 && Object.keys(value).some(key => ROOT_USAGE_FIELDS.has(key))) {
    return value;
  }

  return null;
}
