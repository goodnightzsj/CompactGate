import type { IncomingHttpHeaders } from "node:http";
import { isRecord, looksLikeZstd, readTrimmedString } from "./http-utils.js";
import { conversationResourceId, responseResourceId } from "./primary-failover-context.js";
import type {
  PrimaryResultCategory,
  PrimaryRouteRequestContext,
  PrimaryRouteResult
} from "./primary-failover-types.js";
import { sseDataFrames } from "./sse-frames.js";
import { decodeResponseText, parseJsonRecord } from "./usage-utils.js";

const RATE_LIMIT_FALLBACK_MS = 60 * 1000;
const RATE_LIMIT_MAX_MS = 10 * 60 * 1000;

export function classifyPrimaryRouteResult(
  result: PrimaryRouteResult,
  context: PrimaryRouteRequestContext = {},
  targetModel: string | null = context.model ?? null
): PrimaryResultCategory {
  const summary = result.errorSummary?.toLowerCase() ?? "";

  // Explicit transport ownership wins over text from an upstream error body.
  if (
    result.streamOutcome === "client_cancel" ||
    result.streamOutcome === "client_cancel_after_terminal" ||
    (result.streamOutcome == null && isClientCancelSummary(summary))
  ) {
    return "client_cancel";
  }

  if (result.status >= 200 && result.status < 300 && !result.errorSummary) {
    return "success";
  }

  if (result.status === 400 || result.status === 404) {
    const requestFailure = classifyModelFailure(result, summary, targetModel);
    if (requestFailure) return requestFailure;
  }

  if (result.status === 400 || result.status === 422) {
    return "request_shape";
  }

  if (result.status === 429) {
    return "rate_limit";
  }

  if (result.status === 401 || isAuthFailureSummary(summary)) {
    return "auth";
  }

  if (result.status === 402 || result.status === 403 || isQuotaFailureSummary(summary)) {
    return "quota";
  }

  if (result.status === 404 && (responseResourceId(context.endpoint ?? null, context.method ?? "POST") || conversationResourceId(context))) {
    return "request_shape";
  }

  if (
    result.status === 408 ||
    result.status >= 500 ||
    isReconnectLikePrimaryFailure(result.status, result.errorSummary)
  ) {
    return "transient";
  }

  return result.status >= 400 || result.errorSummary ? "transient" : "success";
}

export function isReconnectLikePrimaryFailure(status: number, errorSummary: string | null): boolean {
  if (!errorSummary) {
    return false;
  }

  const lower = errorSummary.toLowerCase();
  if (
    status >= 200 &&
    status < 300 &&
    (
      lower.includes("openai stream closed before response.completed") ||
      lower.includes("stream closed before response.completed") ||
      lower.includes("not text/event-stream") ||
      lower.includes("without response.completed") ||
      lower.includes("without a terminal event or output token")
    )
  ) {
    return true;
  }

  if (status < 500) {
    return false;
  }

  return [
    "reconnect",
    "response aborted",
    "socket hang up",
    "econnreset",
    "network socket disconnected",
    "stream disconnected before valid content",
    "stream closed before response.completed",
    "upstream_stream_error",
    "received 0 chars"
  ].some((pattern) => lower.includes(pattern));
}

export function rateLimitCooldownMs(headers: IncomingHttpHeaders | undefined, failureCount: number, now: number): number {
  const retryAfterMs = parseRetryAfterMs(headers, now);
  // A `Retry-After: 0` (or an already-past date) used to mean *no* cooldown at
  // all, so a profile that had just crossed the 11-failure rate-limit threshold
  // was immediately eligible again and kept absorbing 429s. Zero is not a
  // meaningful instruction to a scheduler; fall back to the backoff.
  if (retryAfterMs !== null && retryAfterMs > 0) {
    return Math.min(RATE_LIMIT_MAX_MS, retryAfterMs);
  }

  return Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_FALLBACK_MS * 2 ** Math.max(0, failureCount - 1));
}

export function readResponseId(result: PrimaryRouteResult): string | null {
  const explicit = readTrimmedString(result.responseId);
  if (explicit) {
    return explicit;
  }

  const body = result.responseBody;
  if (!body || body.byteLength === 0) {
    return null;
  }

  const headers = result.responseHeaders;
  // Some older relays omit the zstd header; response IDs were already recognized from its frame magic.
  const text = decodeResponseText(body, !headers?.["content-encoding"] && looksLikeZstd(body)
    ? { ...headers, "content-encoding": "zstd" } : headers);
  if (text === null) return null;
  const contentType = readHeader(result.responseHeaders?.["content-type"])?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream")) {
    return readSseResponseId(text);
  }

  return readJsonResponseId(text);
}

/**
 * Exported for the HTTP-status retry loop in `upstream-client.ts`, which needs the
 * same Retry-After reading but has only headers, not a `PrimaryRouteResult`.
 */
export function parseRetryAfterMs(headers: IncomingHttpHeaders | undefined, now: number): number | null {
  const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
  const milliseconds = readHeader(headers?.["retry-after-ms"]);
  if (milliseconds && numeric.test(milliseconds)) {
    const delay = Number(milliseconds);
    if (Number.isFinite(delay) && delay >= 0) return Math.round(delay);
  }
  const value = readHeader(headers?.["retry-after"]);
  if (!value) {
    return null;
  }

  if (numeric.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isFinite(delay) && delay >= 0 ? Math.round(delay) : null;
  }

  const timestamp = Date.parse(value);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - now);
  }

  return null;
}

function readSseResponseId(text: string): string | null {
  for (const data of sseDataFrames(text)) {
    const responseId = readJsonResponseId(data);
    if (responseId) {
      return responseId;
    }
  }

  return null;
}

export function readJsonResponseId(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) {
      return null;
    }

    return readTrimmedString(parsed.id) ??
      (isRecord(parsed.response) ? readTrimmedString(parsed.response.id) : null);
  } catch {
    return null;
  }
}

function isClientCancelSummary(summary: string): boolean {
  return (
    summary.includes("client disconnected before upstream response completed") ||
    summary.includes("client canceled") ||
    summary.includes("client cancelled")
  );
}

function isAuthFailureSummary(summary: string): boolean {
  return [
    "invalid api key",
    "invalid token",
    "unauthorized",
    "authentication",
    "auth token",
    "api key is invalid"
  ].some((pattern) => summary.includes(pattern));
}

function isQuotaFailureSummary(summary: string): boolean {
  return [
    "insufficient balance",
    "insufficient_quota",
    "quota exceeded",
    "credit balance",
    "billing",
    "account balance"
  ].some((pattern) => summary.includes(pattern));
}

function classifyModelFailure(result: PrimaryRouteResult, summary: string, targetModel: string | null): "request_shape" | "model_incompatible" | null {
  const body = result.responseBody && parseJsonRecord(result.responseBody, result.responseHeaders);
  const error = isRecord(body?.error) ? body.error : body;
  const code = readTrimmedString(error?.code)?.toLowerCase();
  const param = readTrimmedString(error?.param)?.toLowerCase();
  if (param && param !== "model" || code && /^(?:unsupported|unknown|invalid|missing|required)_parameter$/.test(code)) return "request_shape";
  if (code && /^(?:model_(?:not_found|not_supported|unavailable|unsupported)|(?:unknown|unsupported)_model)$/.test(code)) return "model_incompatible";
  // A parameter may be unsupported *with* a model; only a verdict about the model cools it.
  const message = summary.replace(/^upstream returned http (?:400|404):\s*/, "");
  if (/^(?:(?:the|this|requested|unknown|unsupported) )?model (?:parameters?|arguments?|options?|fields?|features?)\b/.test(message)) return "request_shape";
  const bareModel = /^(?:unknown|unsupported) model\s+([\w./:-]+?)[.!]?$/.exec(message)?.[1];
  if (bareModel && (param === "model" || (targetModel ? bareModel === targetModel.toLowerCase() : /[\d./:-]/.test(bareModel)))) {
    return "model_incompatible";
  }
  return /^(?:(?:the|this|requested) )?model(?:\s+['"`]?[\w./:-]+['"`]?)?\s+(?:(?:is|was)\s+)?(?:not found|does not exist|unavailable|unsupported|not supported)\b/.test(message) ||
    /^(?:unknown|unsupported) model(?:$|\s*[:.(]|\s+['"`]|\s+(?:for|on) (?:this|the) endpoint\b)/.test(message)
    ? "model_incompatible" : null;
}

function readHeader(value: IncomingHttpHeaders[string]): string | null {
  return readTrimmedString(Array.isArray(value) ? value[0] : value);
}
