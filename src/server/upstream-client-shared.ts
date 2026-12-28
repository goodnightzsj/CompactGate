import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { copyResponseHeaders, decodeBodyText } from "./http-utils.js";
import {
  createAnthropicStreamObserver,
  createOpenAiStreamObserver,
  type OpenAiStreamObserverOptions,
  type OpenAiStreamSummary
} from "./upstream-openai-stream.js";
import {
  UpstreamResponseLimitError,
  normalizeMaxBufferedResponseBytes
} from "./upstream-response-buffer.js";
import type { ProviderStateFailure } from "./provider-state-errors.js";
import type { ClientDisconnectPhase, StreamOutcome } from "../shared/types.js";
import { decodeResponseText } from "./usage-utils.js";

export interface BufferedUpstreamOptions {
  req: IncomingMessage;
  res: ServerResponse;
  upstream: URL;
  startedAt: number;
  timeoutMs: number;
  timeoutMessage: string;
  /** Fires once a ClientRequest exists, never for local preflight rejection. */
  onAttemptStarted?: () => void;
  requestHeaders: Record<string, string>;
  proxyUrl?: string;
  body: Buffer;
  extraResponseHeaders: Record<string, string>;
  writeResponse?: boolean;
  deferHttpErrors?: boolean;
  deferProviderStateStreamErrors?: boolean;
  deferSearchStreamErrors?: boolean;
  /** Also defer non-unsupported pre-output SSE errors so a search_failure fallback can replace them. */
  deferAnySearchStreamErrors?: boolean;
  deferRetryableStreamErrors?: boolean;
  maxBufferedResponseBytes?: number;
  requireCompleteResponse?: boolean;
  /** JSON carries continuation IDs as well as diagnostics and must stay complete. */
  requireCompleteJsonResponse?: boolean;
  rejectHtmlResponse?: boolean;
  maxDeferredHttpErrorBytes?: number;
  maxObservedStreamEventBytes?: number;
  onOpenAiSourceEvent?: OpenAiStreamObserverOptions["onEvent"];
  streamProtocol?: "openai" | "anthropic";
  responseTransform?: (status: number, headers: IncomingHttpHeaders) => UpstreamResponseTransform | null;
}

export interface UpstreamResponseTransform {
  stream: Duplex;
  /** Finish already received bytes without declaring a compressed transport EOF. */
  cancelAfterTerminal?: () => void;
  responseHeaders: IncomingHttpHeaders;
  streamProtocol: "openai" | "anthropic";
  sourceStreamProtocol?: "codex";
  /** Source terminal observed by a protocol adapter, even when output is JSON. */
  sawTerminalEvent?: boolean;
  /**
   * Set by the transform when it could not translate the upstream body and emitted
   * a fallback error envelope instead. The envelope keeps the client from seeing a
   * dropped socket, but the request still failed: without this the failure would be
   * invisible to the log and — on a 2xx status, where nothing else marks it — would
   * reach failover as a *success*, resetting the profile's failure counters and
   * reinforcing stickiness onto an upstream that just returned garbage.
   */
  translationError?: string;
}

export interface BufferedUpstreamResult {
  status: number;
  deferredProviderStateFailure?: ProviderStateFailure;
  deferredSearchFailure?: boolean;
  /** Pre-output SSE error deferred for the search_failure policy (not remembered as unsupported). */
  deferredSearchError?: boolean;
  errorSummary: string | null;
  responseBody: Buffer;
  responseBodyBytes?: number;
  responseBodyTruncated: boolean;
  responseHeaders: IncomingHttpHeaders;
  firstTokenMs: number | null;
  streamSummary: OpenAiStreamSummary | null;
  clientStreamSummary?: OpenAiStreamSummary | null;
  clientResponseBody?: Buffer | null;
  clientResponseBodyBytes?: number;
  clientResponseBodyTruncated?: boolean;
  clientResponseHeaders?: IncomingHttpHeaders | null;
  clientDisconnectPhase: ClientDisconnectPhase;
}

export type UpstreamFailureKind =
  | "client_cancel"
  | "upstream_stream_incomplete"
  | "upstream_request_error"
  | "timeout";

export interface UpstreamFailureDetails {
  status: number | null;
  responseBody: Buffer;
  responseBodyBytes?: number;
  responseBodyTruncated: boolean;
  responseHeaders: IncomingHttpHeaders;
  firstTokenMs: number | null;
  streamSummary: OpenAiStreamSummary | null;
  clientDisconnectPhase: ClientDisconnectPhase;
  kind: UpstreamFailureKind;
}

export class UpstreamRequestError extends Error {
  constructor(
    message: string,
    readonly details: UpstreamFailureDetails,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "UpstreamRequestError";
  }
}

export const RETRY_BACKOFF_BASE_MS = 250;
// Well under any sane per-request timeout: this delay is spent inside the caller's
// budget, so a long one just converts a retryable status into a timeout.
export const RETRY_BACKOFF_MAX_MS = 8000;

const DEFERRED_RESPONSE_BUFFER_LIMIT_ERROR =
  "Upstream response exceeded the internal buffer limit before it could be forwarded.";

export interface OpenAiUpstreamOptions extends BufferedUpstreamOptions {
  retryEmptyStreamError?: boolean;
  retryHttpStatuses?: readonly number[];
  maxHttpStatusRetries?: number;
}


export function buildDeferredBufferLimitResult(result: BufferedUpstreamResult): BufferedUpstreamResult {
  const responseBody = Buffer.from(JSON.stringify({
    error: DEFERRED_RESPONSE_BUFFER_LIMIT_ERROR
  }, null, 2));
  return {
    ...result,
    status: 502,
    errorSummary: DEFERRED_RESPONSE_BUFFER_LIMIT_ERROR,
    responseBody,
    responseBodyTruncated: true,
    responseHeaders: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(responseBody.byteLength)
    }
  };
}

export function summarizeOpenAiStreamFailure(result: BufferedUpstreamResult): string | null {
  if (result.status < 200 || result.status >= 300) {
    return null;
  }

  if (!result.streamSummary) {
    return "OpenAI stream response was not text/event-stream.";
  }

  const summary = result.streamSummary;
  if (summary.errorSummary) return summary.errorSummary;
  if (summary.sawFailedEvent) {
    return "OpenAI stream ended with response.failed.";
  }

  if (summary.sawIncompleteEvent) {
    return "OpenAI stream ended with response.incomplete.";
  }

  if (summary.decodeError) {
    return "OpenAI stream could not be decoded for completion observation.";
  }

  if (summary.sawCompletedEvent || summary.sawDoneMarker) {
    return null;
  }

  if (summary.sawOutputEvent) {
    return "OpenAI stream closed before response.completed.";
  }

  return summary.eventCount > 0
    ? "OpenAI stream ended without response.completed, [DONE], or output token."
    : "OpenAI stream closed before response.completed.";
}

export function classifyOpenAiUpstreamResult(result: BufferedUpstreamResult): StreamOutcome {
  if (result.status >= 400) {
    return "upstream_http_error";
  }

  const summary = result.streamSummary;
  if (result.errorSummary || summary?.errorSummary || summary?.sawFailedEvent || summary?.sawIncompleteEvent || summary?.decodeError) {
    return "upstream_stream_incomplete";
  }

  if (result.clientDisconnectPhase === "after_terminal") {
    return "success";
  }

  if (result.clientDisconnectPhase === "before_terminal") {
    return "client_cancel";
  }

  if (summary && !summary.sawCompletedEvent && !summary.sawDoneMarker) {
    return "upstream_stream_incomplete";
  }

  return "success";
}

export function classifyAnthropicUpstreamResult(result: BufferedUpstreamResult): StreamOutcome {
  if (result.status >= 400) {
    return "upstream_http_error";
  }

  const summary = result.streamSummary;
  if (summary?.sawFailedEvent) {
    return "upstream_stream_error";
  }

  if (result.errorSummary) {
    return summary && !summary.sawCompletedEvent ? "upstream_stream_incomplete" : "upstream_stream_error";
  }

  if (summary?.decodeError) return "upstream_stream_incomplete";

  if (result.clientDisconnectPhase === "after_terminal") {
    return "success";
  }

  if (result.clientDisconnectPhase === "before_terminal") {
    return "client_cancel";
  }

  if (summary && !summary.sawCompletedEvent) {
    return "upstream_stream_incomplete";
  }

  return "success";
}

export function summarizeAnthropicStreamFailure(result: BufferedUpstreamResult): string | null {
  if (result.status < 200 || result.status >= 300 || !result.streamSummary) {
    return null;
  }

  const summary = result.streamSummary;
  if (summary.sawFailedEvent) {
    return summary.errorSummary ?? "Anthropic stream ended with an error event.";
  }

  if (summary.decodeError) {
    return "Anthropic stream could not be decoded for completion observation.";
  }

  if (summary.sawCompletedEvent) {
    return null;
  }

  return summary.eventCount > 0
    ? "Anthropic stream closed before message_stop."
    : "Anthropic stream ended without an observable event.";
}

export function isRetryableEmptyStreamUpstreamError(result: BufferedUpstreamResult): boolean {
  if (result.status < 500 || result.responseBodyTruncated) {
    return false;
  }

  // Headerless relays can still send gzip or zstd; declared codings must decode successfully.
  const decoded = result.responseHeaders["content-encoding"] === undefined
    ? decodeBodyText(result.responseBody)
    : decodeResponseText(result.responseBody, result.responseHeaders);
  if (!decoded) return false;
  const text = decoded.toLowerCase();
  return (
    text.includes("upstream_stream_error") ||
    text.includes("stream disconnected before valid content") ||
    (text.includes("received 0 chars") && text.includes("content is insufficient"))
  );
}

/** Adapt a held final response without replacing the upstream evidence used for recovery. */
export async function applyBufferedResponseTransform(
  options: Pick<BufferedUpstreamOptions, "responseTransform" | "maxBufferedResponseBytes">,
  result: BufferedUpstreamResult
): Promise<void> {
  const transform = options.responseTransform?.(result.status, result.responseHeaders);
  if (!transform) return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  const limit = normalizeMaxBufferedResponseBytes(options.maxBufferedResponseBytes);
  const observer = transform.streamProtocol === "anthropic"
    ? createAnthropicStreamObserver(transform.responseHeaders) : createOpenAiStreamObserver(transform.responseHeaders);
  transform.stream.end(result.responseBody);
  for await (const chunk of transform.stream) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new UpstreamResponseLimitError(limit);
    chunks.push(chunk);
    observer?.observe(chunk);
  }
  result.clientResponseBody = Buffer.concat(chunks);
  result.clientResponseBodyBytes = bytes;
  result.clientResponseBodyTruncated = false;
  result.clientResponseHeaders = transform.responseHeaders;
  result.clientStreamSummary = await observer?.finish() ?? null;
  result.errorSummary ??= transform.translationError ?? null;
}

export function writeBufferedUpstreamResult(
  res: ServerResponse,
  result: Pick<BufferedUpstreamResult, "status" | "responseHeaders" | "responseBody">,
  extraResponseHeaders: Record<string, string>
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }

  copyResponseHeaders(result.responseHeaders, res);
  for (const [name, value] of Object.entries(extraResponseHeaders)) {
    res.setHeader(name, value);
  }
  res.writeHead(result.status);
  res.end(result.responseBody);
}
