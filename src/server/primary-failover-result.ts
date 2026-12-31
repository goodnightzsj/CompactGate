import type { IncomingHttpHeaders } from "node:http";
import { isRecord, looksLikeZstd, readTrimmedString } from "./http-utils.js";
import type {
  PrimaryResultCategory,
  PrimaryRouteRequestContext,
  PrimaryRouteResult
} from "./primary-failover-types.js";
import { sseDataFrames } from "./sse-frames.js";
import { classifyRequestResult } from "./result-category.js";
import { decodeResponseText } from "./usage-utils.js";

const RATE_LIMIT_FALLBACK_MS = 60 * 1000;
const RATE_LIMIT_MAX_MS = 10 * 60 * 1000;

export function classifyPrimaryRouteResult(
  result: PrimaryRouteResult,
  context: PrimaryRouteRequestContext = {},
  targetModel: string | null = context.model ?? null
): PrimaryResultCategory {
  return classifyRequestResult({
    status: result.status,
    errorSummary: result.errorSummary,
    streamOutcome: result.streamOutcome,
    accountFailure: result.accountFailure,
    responseBody: result.responseBody,
    responseHeaders: result.responseHeaders,
    endpoint: context.endpoint ?? null,
    method: context.method ?? "POST",
    model: targetModel
  });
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
    return readResponseIdFromRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

export function readResponseIdFromRecord(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return readTrimmedString(value.id) ??
    (isRecord(value.response) ? readTrimmedString(value.response.id) : null);
}

function readHeader(value: IncomingHttpHeaders[string]): string | null {
  return readTrimmedString(Array.isArray(value) ? value[0] : value);
}
