import { randomUUID } from "node:crypto";
import { isRecord } from "./http-utils.js";
import { parseProtocolJson } from "./protocol-json.js";
import { responseFailureSummary } from "./usage-error.js";
import { normalizeUsageRecord } from "./usage-record.js";
import { usageTotalFloor } from "../shared/usage-total.js";
import type { TokenUsageMetrics } from "./usage-types.js";

export class ProtocolConversionError extends Error {
  constructor(message: string, readonly status = 422) {
    super(message);
    this.name = "ProtocolConversionError";
  }
}

export class UnsupportedClientProtocolError extends ProtocolConversionError {
  constructor(message: string) {
    super(message, 400);
    this.name = "UnsupportedClientProtocolError";
  }
}

export const COMPACT_GATE_STATE_PREFIX = "cg1_";

export const MAX_COMPACT_GATE_STATE_BYTES = 8 * 1024 * 1024;

export function encodeCompactGateState(value: Record<string, unknown>): string {
  const serialized = JSON.stringify({ v: 1, ...value });
  const encoded = Buffer.from(serialized);
  // Share the decode budget so emitted state remains replayable next turn.
  if (encoded.byteLength > MAX_COMPACT_GATE_STATE_BYTES) {
    // Preserve the existing 502 contract when translated state cannot be emitted.
    throw new ProtocolConversionError(
      `CompactGate state payload exceeds ${MAX_COMPACT_GATE_STATE_BYTES} bytes.`,
      502
    );
  }
  return `${COMPACT_GATE_STATE_PREFIX}${encoded.toString("base64url")}`;
}

export function decodeCompactGateState(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || !value.startsWith(COMPACT_GATE_STATE_PREFIX)) {
    return null;
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(value.slice(COMPACT_GATE_STATE_PREFIX.length), "base64url");
  } catch {
    return null;
  }
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_COMPACT_GATE_STATE_BYTES) {
    return null;
  }
  try {
    const parsed = JSON.parse(decoded.toString("utf8")) as unknown;
    return isRecord(parsed) && parsed.v === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function encodeCompactGateCompactionSummary(summary: string): string {
  return encodeCompactGateState({ kind: "compaction_summary", summary, instance_id: randomUUID() });
}

export function decodeCompactGateCompactionSummary(value: unknown): string | null {
  const state = decodeCompactGateState(value);
  return state?.kind === "compaction_summary" && typeof state.summary === "string" && state.summary.trim()
    ? state.summary
    : null;
}

export function anthropicIncompleteDetails(stopReason: unknown): { reason: "max_output_tokens" | "content_filter" } | null {
  if (stopReason === "max_tokens") return { reason: "max_output_tokens" };
  return stopReason === "refusal" ? { reason: "content_filter" } : null;
}

export function openAiErrorToAnthropic(
  body: Record<string, unknown>,
  status: number
): Record<string, unknown> {
  const source = isRecord(body.error) ? body.error : body;
  return {
    type: "error",
    error: {
      type: anthropicErrorType(status, source.type),
      message: typeof source.message === "string"
        ? source.message
        : responseFailureSummary(body) ?? `OpenAI upstream returned HTTP ${status}.`
    }
  };
}

/** Messages cannot deliver or poll a cancelled or still-pending Responses result. */

export function anthropicErrorType(status: number, sourceType: unknown): string {
  if (status === 400 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "api_error";
  return typeof sourceType === "string" ? sourceType : "api_error";
}

export function openAiMessageFailure(body: Record<string, unknown>, status: number): Record<string, unknown> | null {
  if (body.error != null || body.type === "error" || body.status === "failed") return openAiErrorToAnthropic(body, status);
  if (body.status === "cancelled" || body.status === "in_progress" || body.status === "queued") {
    return openAiErrorToAnthropic({ message: `OpenAI response has no final message (status: ${body.status}).` }, 502);
  }
  return null;
}

export function openAiUsageToAnthropic(value: unknown): Record<string, unknown> {
  return usageMetricsToAnthropic(normalizeUsageRecord(isRecord(value) ? value : {}));
}

/** Keep the source cache dialect through JSON conversion and cumulative stream updates. */

export function usageMetricsToAnthropic(usage: TokenUsageMetrics | null): Record<string, unknown> {
  const promptTokens = usage?.inputTokens ?? 0;
  const cachedTokens = usage?.additiveCachedInputTokens ? usage.cacheReadInputTokens : usage?.cachedInputTokens ?? null;
  const cacheWriteTokens = usage?.cacheCreationInputTokens ?? null;
  const result: Record<string, unknown> = {
    input_tokens: usage?.additiveCachedInputTokens ? promptTokens
      : Math.max(0, promptTokens - (cachedTokens ?? 0) - (cacheWriteTokens ?? 0)),
    output_tokens: usage ? usageTotalFloor({ ...usage, inputTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null }) ?? 0 : 0
  };
  if (cachedTokens !== null) {
    result.cache_read_input_tokens = cachedTokens;
  }
  if (cacheWriteTokens !== null) {
    result.cache_creation_input_tokens = cacheWriteTokens;
  }
  // Preserve a known aggregate without inventing its missing read/write split.
  if (usage?.additiveCachedInputTokens && usage.cachedInputTokens !== null &&
      (cachedTokens === null || cacheWriteTokens === null) && usage.cachedInputTokens > (cachedTokens ?? 0) + (cacheWriteTokens ?? 0)) {
    result.cached_input_tokens = usage.cachedInputTokens;
  }
  const reasoningTokens = usage?.reasoningTokens ?? null;
  const cachedOutputTokens = usage?.cachedOutputTokens ?? null;
  if (reasoningTokens !== null || cachedOutputTokens !== null) {
    result.output_tokens_details = {
      ...(reasoningTokens !== null ? { thinking_tokens: reasoningTokens } : {}),
      ...(cachedOutputTokens !== null ? { cached_tokens: cachedOutputTokens } : {})
    };
  }
  if (reasoningTokens !== null) result.reasoning_tokens = reasoningTokens;
  return result;
}

export function openAiStopReason(
  response: Record<string, unknown>
): "end_turn" | "max_tokens" | "tool_use" | "refusal" {
  if (
    response.status === "incomplete" &&
    isRecord(response.incomplete_details) &&
    response.incomplete_details.reason === "max_output_tokens"
  ) {
    return "max_tokens";
  }
  // A filtered turn reported as end_turn reached the client as an ordinary empty
  // assistant message, so it looked like the model simply had nothing to say.
  // Anthropic has a stop reason for exactly this.
  if (
    isRecord(response.incomplete_details) &&
    response.incomplete_details.reason === "content_filter"
  ) {
    return "refusal";
  }
  const output = Array.isArray(response.output) ? response.output : [];
  return output.some((item) => isRecord(item) && (item.type === "function_call" || item.type === "custom_tool_call"))
    ? "tool_use"
    : "end_turn";
}

export function anthropicErrorToOpenAi(
  body: Record<string, unknown>,
  status: number
): Record<string, unknown> {
  const source = isRecord(body.error) ? body.error : body.error != null ? { message: body.error } : body;
  const code = typeof source.type === "string" && !(source === body && source.type === "message") ? source.type : null;
  return {
    error: {
      message: typeof source.message === "string" ? source.message
        : responseFailureSummary(body) ?? `Anthropic upstream returned HTTP ${status}.`,
      type: code ?? "upstream_error",
      code
    }
  };
}

export function anthropicUsageToResponses(value: unknown): Record<string, unknown> | null {
  return usageMetricsToResponses(isRecord(value) ? normalizeUsageRecord(value) : null);
}

/** Fold cache totals without reconstructing or inventing their missing components. */

export function usageMetricsToResponses(usage: TokenUsageMetrics | null): Record<string, unknown> | null {
  if (!usage || usage.totalTokens === null) return null;
  const cachedTokens = usage.additiveCachedInputTokens ? usage.cacheReadInputTokens : usage.cachedInputTokens;
  const cacheWriteTokens = usage.cacheCreationInputTokens;
  const result: Record<string, unknown> = {
    input_tokens: usageTotalFloor({ ...usage, outputTokens: null, cachedOutputTokens: null, reasoningTokens: null }) ?? 0,
    output_tokens: usageTotalFloor({ ...usage, inputTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null }) ?? 0,
    total_tokens: usage.totalTokens
  };
  if (cachedTokens !== null || cacheWriteTokens !== null) {
    result.input_tokens_details = {
      ...(cachedTokens !== null ? { cached_tokens: cachedTokens } : {}),
      ...(cacheWriteTokens !== null ? { cache_write_tokens: cacheWriteTokens } : {})
    };
  }
  if (usage.reasoningTokens !== null || usage.cachedOutputTokens !== null) {
    result.output_tokens_details = {
      ...(usage.reasoningTokens !== null ? { reasoning_tokens: usage.reasoningTokens } : {}),
      ...(usage.cachedOutputTokens !== null ? { cached_tokens: usage.cachedOutputTokens } : {})
    };
  }
  return result;
}

export function chatUsageToResponses(value: unknown): Record<string, unknown> | null {
  return usageMetricsToResponses(isRecord(value) ? normalizeUsageRecord(value) : null);
}

export function serializeAnthropicToolInput(value: unknown, status: number): string {
  if (!isRecord(value)) throw new ProtocolConversionError("Anthropic tool_use input must be a JSON object.", status);
  return JSON.stringify(value);
}

/**
 * Parses a tool-call `arguments` payload into an object. Callers supply the
 * status and messages because the two directions report differently: the
 * OpenAI->Anthropic path distinguishes "not valid JSON" from "not an object"
 * as 502s, while the request path reports one 400 for both.
 */

export function parseToolArguments(
  value: unknown,
  status: number,
  invalidJsonMessage: string,
  notObjectMessage = invalidJsonMessage
): Record<string, unknown> {
  if (isRecord(value)) {
    return value;
  }
  if (value == null || value === "") {
    return {};
  }
  if (typeof value !== "string") {
    throw new ProtocolConversionError(notObjectMessage, status);
  }
  try {
    const parsed = parseProtocolJson(value, true);
    if (isRecord(parsed)) {
      return parsed;
    }
  } catch {
    throw new ProtocolConversionError(invalidJsonMessage, status);
  }
  throw new ProtocolConversionError(notObjectMessage, status);
}

/**
 * A Chat `tool` message carries one string, but a Responses function_call_output
 * (and the Anthropic tool_result it was converted from) carries content blocks.
 * Stringifying the array handed the model raw JSON markup instead of the tool's
 * output — the normal path, since Claude Code always sends block arrays.
 */

export function toolOutputText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toolOutputBlockText).join("\n");
  }
  return JSON.stringify(value ?? null);
}

export function toolOutputBlockText(block: unknown): string {
  if (typeof block === "string") {
    return block;
  }
  if (!isRecord(block)) {
    return JSON.stringify(block ?? null);
  }
  if (block.type === "input_file") {
    throw new ProtocolConversionError("OpenAI Chat tool messages cannot carry an input_file.");
  }
  if (typeof block.text === "string") {
    return block.text;
  }
  // An image cannot travel in a Chat tool message. Name it rather than inlining
  // base64 the model still cannot see but would be billed for as text.
  if (typeof block.type === "string" && block.type.includes("image")) {
    return "[image]";
  }
  return JSON.stringify(block);
}

export function positiveInteger(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) > 0 ? value as number : null;
}

export function nonNegativeInteger(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : null;
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readTrimmedText(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > 0 ? text : null;
}

export function hasCompactionTrigger(value: unknown): boolean {
  return Array.isArray(value) && value.some((item) => isRecord(item) && item.type === "compaction_trigger");
}

export function chatToolArguments(value: unknown, status: number): string {
  if (typeof value === "string") {
    return value;
  }
  if (isRecord(value)) {
    return JSON.stringify(value);
  }
  if (value === undefined || value === null) {
    return "{}";
  }
  throw new ProtocolConversionError("OpenAI Chat function arguments must be a JSON string or object.", status);
}

export function responsesSystem(value: unknown): Array<Record<string, unknown>> {
  if (typeof value === "string" && value.length > 0) {
    return [{ type: "text", text: value }];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    if (typeof item === "string") {
      return [{ type: "text", text: item }];
    }
    if (isRecord(item) && typeof item.text === "string") {
      return [{ type: "text", text: item.text }];
    }
    return [];
  });
}

/**
 * Chat has no `reasoning` object, but it does have a `reasoning_effort` scalar.
 * `rewritePrimaryBody` injects `reasoning: {effort}` from `primary.reasoning_effort`
 * on every /responses request, so an effort-only object has to translate rather
 * than be refused — otherwise CompactGate rejects the request it just built.
 *
 * Siblings of `effort` are ignored rather than disqualifying: Codex sends
 * `{context, effort}` on 100% of real requests, and the Anthropic→Responses
 * translation above produces `{effort, summary}`. Requiring a lone `effort` key
 * meant the carve-out never matched real traffic, so every such request fell
 * through to the blanket rejection. Nothing Chat accepts can express either
 * sibling, which is why dropping them is the whole of the translation.
 * The value is passed through verbatim; the upstream owns which efforts it takes.
 */

export function rejectResponsesBackground(background: unknown): void {
  if (background != null && background !== false) {
    throw new ProtocolConversionError("Responses background cannot be translated to this upstream protocol.");
  }
}
