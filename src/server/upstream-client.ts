import http, {
  validateHeaderValue,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse
} from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import { copyResponseHeaders, decodeBodyText } from "./http-utils.js";
import {
  createAnthropicStreamObserver,
  createOpenAiStreamObserver,
  type OpenAiStreamObserverOptions,
  type OpenAiStreamSummary
} from "./upstream-openai-stream.js";
import { parseRetryAfterMs } from "./primary-failover-result.js";
import { drainUpstreamResponse, resolveUpstreamAgent, type UpstreamRequestOptions } from "./upstream-proxy-agent.js";
import { createUpstreamTransportDiagnostics } from "./upstream-transport-diagnostics.js";
import {
  appendBufferedResponseChunk,
  DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES,
  MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES,
  UpstreamResponseLimitError,
  normalizeMaxBufferedResponseBytes,
  normalizeMaxObservedStreamEventBytes
} from "./upstream-response-buffer.js";
import { extractResponseErrorSummary } from "./usage.js";
import { decodeResponseText } from "./usage-utils.js";
import { ProviderStateStreamGate } from "./provider-state-stream.js";
import { classifyProviderStateFailure, type ProviderStateFailure } from "./provider-state-errors.js";
import type { ClientDisconnectPhase, StreamOutcome } from "../shared/types.js";
import { isUnsupportedWebSearchError } from "./web-search-capabilities.js";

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

const RETRY_BACKOFF_BASE_MS = 250;
// Well under any sane per-request timeout: this delay is spent inside the caller's
// budget, so a long one just converts a retryable status into a timeout.
const RETRY_BACKOFF_MAX_MS = 8000;

const DEFERRED_RESPONSE_BUFFER_LIMIT_ERROR =
  "Upstream response exceeded the internal buffer limit before it could be forwarded.";

export interface OpenAiUpstreamOptions extends BufferedUpstreamOptions {
  retryEmptyStreamError?: boolean;
  retryHttpStatuses?: readonly number[];
  maxHttpStatusRetries?: number;
}

export function sendBufferedUpstreamRequest(
  options: BufferedUpstreamOptions
): Promise<BufferedUpstreamResult> {
  const client = options.upstream.protocol === "https:" ? https : http;
  const headers = { ...options.requestHeaders };
  headers["content-length"] = String(options.body.byteLength);
  if (!headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  delete headers["transfer-encoding"];

  return new Promise((resolve, reject) => {
    let settled = false;
    let upstreamReq: http.ClientRequest | null = null;
    let activeResponse: ActiveUpstreamResponse | null = null;
    const connectionAbort = new AbortController();
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let diagnostics: ReturnType<typeof createUpstreamTransportDiagnostics> = null;
    let interruption: Promise<void> | undefined;

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      options.res.off("close", handleClientClose);
      options.res.off("error", handleClientError);
      upstreamReq?.off("timeout", handleTimeout);
    };

    const resolveOnce = (result: BufferedUpstreamResult) => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      diagnostics?.settle(options.streamProtocol === "anthropic" ? classifyAnthropicUpstreamResult(result) : classifyOpenAiUpstreamResult(result));
      resolve(result);
    };

    const rejectOnce = (error: Error) => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      const kind = error instanceof UpstreamRequestError ? error.details.kind : "upstream_request_error";
      diagnostics?.closing(kind);
      diagnostics?.settle(kind);
      connectionAbort.abort();
      activeResponse?.streamObserver?.abort();
      activeResponse?.clientStreamObserver?.abort();
      activeResponse?.providerStateGate?.destroy();
      if (activeResponse?.responseTransform) {
        const transform = activeResponse.responseTransform.stream;
        activeResponse.response.unpipe(transform);
        transform.unpipe(options.res);
        transform.destroy();
      }
      upstreamReq?.destroy();
      reject(error);
    };

    const responseDetails = (
      kind: UpstreamFailureKind,
      clientDisconnectPhase: ClientDisconnectPhase
    ): UpstreamFailureDetails => ({
      status: activeResponse?.status ?? null,
      responseBody: activeResponse ? Buffer.concat(activeResponse.responseChunks) : Buffer.alloc(0),
      responseBodyBytes: activeResponse?.responseBodyBytes ?? 0,
      responseBodyTruncated: activeResponse?.responseBodyTruncated ?? false,
      responseHeaders: activeResponse?.response.headers ?? {},
      firstTokenMs: activeResponse?.firstTokenMs ?? null,
      streamSummary: activeResponse?.streamObserver?.snapshot() ?? null,
      clientDisconnectPhase,
      kind
    });

    function handleClientClose() {
      if (options.res.writableEnded || settled) {
        return;
      }

      if (settleAfterTerminal("client")) {
        return;
      }

      const details = responseDetails(
        "client_cancel",
        activeResponse ? "before_terminal" : "before_headers"
      );
      const error = new UpstreamRequestError(
        "Client disconnected before upstream response completed.",
        details
      );
      rejectOnce(error);
    }

    function handleClientError(error: Error) {
      // A late sink error must not replace an upstream result already observed
      // or being resolved (including an adapter's asynchronous flush).
      if (settled || settleAfterTerminal("client")) {
        return;
      }
      rejectOnce(new UpstreamRequestError(error.message, responseDetails("client_cancel", "none"), { cause: error }));
    }

    function handleTimeout(cause?: Error) {
      const error = new UpstreamRequestError(
        options.timeoutMessage,
        responseDetails("timeout", activeResponse ? "before_terminal" : "before_headers"),
        cause ? { cause } : undefined
      );
      rejectOnce(error);
    }

    function handleUpstreamRequestError(error: Error) {
      if (error.name === "TimeoutError") {
        handleTimeout(error);
        return;
      }
      handleUpstreamInterruption(error.message, "upstream_request_error", error);
    }

    function handleUpstreamResponseAborted() {
      handleUpstreamInterruption("Upstream response aborted before completion.", "upstream_stream_incomplete");
    }

    function handleUpstreamResponseError(error: Error) {
      handleUpstreamInterruption(error.message, "upstream_stream_incomplete", error);
    }

    function handleUpstreamInterruption(message: string, kind: UpstreamFailureKind, cause?: Error) {
      if (settled || interruption || settleAfterTerminal("upstream")) return;
      const responseState = activeResponse;
      const rejectInterrupted = () => rejectOnce(new UpstreamRequestError(message,
        responseDetails(kind, kind === "upstream_request_error" ? "none" : "before_terminal"), cause ? { cause } : undefined));
      if (!responseState?.streamObserver) { rejectInterrupted(); return; }
      interruption = (async () => {
        // The transport is closed; finish decoding accepted bytes before judging its terminal.
        if (responseState.streamObserver!.input) responseState.response.unpipe(responseState.streamObserver!.input);
        const summary = await responseState.streamObserver!.finish();
        if (settled || responseState.responseResolutionStarted) return;
        if (!summary.sawTerminalEvent || summary.decodeError) { rejectInterrupted(); return; }
        responseState.responseResolutionStarted = true;
        diagnostics?.closing("upstream_after_terminal");
        if (responseState.providerStateGate) {
          responseState.response.unpipe(responseState.providerStateGate);
          // Keep the gate's output attached so pending bytes and classification still reach their owner.
          responseState.providerStateGate.end();
        }
        // Buffered recovery feeds the gate and adapter independently.
        if (!responseState.providerStateGate || options.writeResponse === false) {
          if (responseState.responseTransform) {
            responseState.response.unpipe(responseState.responseTransform.stream);
            responseState.responseTransform.stream.end();
          } else {
            responseState.response.unpipe(options.res);
            if (options.res.headersSent && !options.res.destroyed) options.res.end();
          }
        }
        await resolveUpstreamResponse(responseState);
      })().catch(error => rejectOnce(new UpstreamRequestError(error instanceof Error ? error.message : message,
        responseDetails(kind, "before_terminal"), { cause: error })));
    }

    const remainingMs = options.startedAt + options.timeoutMs - performance.now();
    if (options.res.destroyed) {
      rejectOnce(new UpstreamRequestError("Client disconnected before upstream response completed.", responseDetails("client_cancel", "before_headers")));
      return;
    }
    if (remainingMs <= 0) {
      handleTimeout();
      return;
    }
    const requestOptions: UpstreamRequestOptions = {
      method: options.req.method,
      headers,
      proxyConnectSignal: connectionAbort.signal,
      timeout: remainingMs
    };
    const agent = resolveUpstreamAgent(options.upstream, options.proxyUrl);
    if (agent) {
      requestOptions.agent = agent;
    }
    diagnostics = createUpstreamTransportDiagnostics(options.upstream, options.extraResponseHeaders["x-compactgate-request-id"], options.startedAt);

    upstreamReq = client.request(
      options.upstream,
      requestOptions,
      (response) => {
        diagnostics?.attachResponse(response);
        if (settled) { response.destroy(); return; }
        const status = response.statusCode ?? 502;
        const responseChunks: Buffer[] = [];
        const shouldDeferHttpError = options.deferHttpErrors === true && status >= 400;
        const shouldDeferRetryableResponse =
          options.deferRetryableStreamErrors === true && status >= 500;
        const shouldDeferResponse = shouldDeferHttpError || shouldDeferRetryableResponse;
        const shouldWriteResponse = options.writeResponse !== false && !shouldDeferResponse;
        const requireCompleteJson = options.requireCompleteJsonResponse === true && status < 400 &&
          String(response.headers["content-type"] ?? "").toLowerCase().includes("application/json");
        const requireCompleteResponse = options.requireCompleteResponse || requireCompleteJson;
        const maxBufferedResponseBytes = shouldDeferHttpError
          ? normalizeMaxBufferedResponseBytes(options.maxDeferredHttpErrorBytes)
          : options.writeResponse === false || shouldWriteResponse || shouldDeferRetryableResponse
            ? normalizeMaxBufferedResponseBytes(options.maxBufferedResponseBytes ?? (requireCompleteJson ? MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES : undefined))
            : Number.POSITIVE_INFINITY;
        let responseTransform: UpstreamResponseTransform | null = null;
        try {
          if (options.rejectHtmlResponse && status >= 200 && status < 300 &&
            /^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(String(response.headers["content-type"] ?? ""))) {
            throw new Error("Upstream returned HTML instead of an API response. Check the upstream base_url and endpoint protocol.");
          }
          responseTransform = !shouldDeferResponse
            ? options.responseTransform?.(status, response.headers) ?? null
            : null;
        } catch (error) {
          response.resume();
          rejectOnce(new UpstreamRequestError(
            error instanceof Error ? error.message : "Upstream response transform failed.",
            { ...responseDetails("upstream_request_error", "before_headers"), status, responseHeaders: response.headers },
            { cause: error }
          ));
          return;
        }
        const providerStateGate = !shouldDeferResponse && (options.deferProviderStateStreamErrors === true || options.deferSearchStreamErrors === true) &&
          status >= 200 && status < 300 && String(response.headers["content-type"] ?? "").toLowerCase().includes("text/event-stream")
          ? new ProviderStateStreamGate<ProviderStateFailure | "web_search">(
              response.headers, responseTransform?.sourceStreamProtocol === "codex",
              options.deferSearchStreamErrors ? {
                protocol: options.streamProtocol ?? "openai",
                classify: error => isUnsupportedWebSearchError(400, error) ? "web_search" :
                  options.deferProviderStateStreamErrors ? classifyProviderStateFailure(400, Buffer.from(JSON.stringify({ error }))) : null
              } : undefined
            ) : null;
        const providerStateGateCompletion = providerStateGate ? finished(providerStateGate, { cleanup: true }).catch((error: unknown) => {
          rejectOnce(new UpstreamRequestError(error instanceof Error ? error.message : "Upstream state observation failed.",
            responseDetails("upstream_stream_incomplete", "before_terminal"), { cause: error }));
        }) : null;
        const clientResponseChunks: Buffer[] = [];
        let clientResponseBytes = 0;
        const clientStreamObserver = responseTransform
          ? responseTransform.streamProtocol === "anthropic"
            ? createAnthropicStreamObserver(responseTransform.responseHeaders, { maxEventBytes: normalizeMaxObservedStreamEventBytes(options.maxObservedStreamEventBytes ?? DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES) })
            : createOpenAiStreamObserver(responseTransform.responseHeaders, { maxEventBytes: normalizeMaxObservedStreamEventBytes(options.maxObservedStreamEventBytes ?? DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES) })
          : null;
        let responseTransformCompletion: Promise<void> | null = null;
        if (responseTransform) {
          if (clientStreamObserver?.input) {
            responseTransform.stream.pipe(clientStreamObserver.input, { end: false });
            clientStreamObserver.input.once("close", () => {
              // A failed observer can be the buffered adapter's only pipe destination.
              if (!settled && (!shouldWriteResponse || options.res.destroyed)) responseTransform!.stream.resume();
            });
          }
          responseTransform.stream.on("data", (chunk: Buffer) => {
            responseState.clientResponseBodyBytes += chunk.byteLength;
            const previousBytes = clientResponseBytes;
            clientResponseBytes = appendBufferedResponseChunk(clientResponseChunks, clientResponseBytes, chunk, maxBufferedResponseBytes);
            responseState.clientResponseBodyTruncated ||= clientResponseBytes - previousBytes < chunk.byteLength;
            if (!clientStreamObserver?.input) clientStreamObserver?.observe(chunk);
            if (requireCompleteResponse && responseState.clientResponseBodyTruncated) {
              const cause = new UpstreamResponseLimitError(maxBufferedResponseBytes);
              rejectOnce(new UpstreamRequestError(cause.message, responseDetails("upstream_stream_incomplete", "before_terminal"), { cause }));
              if (options.res.headersSent) options.res.destroy();
            }
          });
          responseTransformCompletion = finished(responseTransform.stream, { cleanup: true }).catch((error: unknown) => {
            if (providerStateGate?.failure) return;
            rejectOnce(new UpstreamRequestError(
              error instanceof Error ? error.message : "Upstream response transform failed.",
              responseDetails("upstream_stream_incomplete", "before_terminal"),
              { cause: error }
            ));
          });
        }
        let bufferedBytes = 0;
        const streamObserver = options.streamProtocol === "anthropic"
          ? createAnthropicStreamObserver(response.headers, {
              requestStartedAt: options.startedAt,
              maxEventBytes: normalizeMaxObservedStreamEventBytes(options.maxObservedStreamEventBytes),
              onTerminalEvent: diagnostics ? () => diagnostics.mark("terminal_observed_ms") : undefined
            })
          : createOpenAiStreamObserver(response.headers, {
              sourceStreamProtocol: responseTransform?.sourceStreamProtocol,
              onEvent: options.onOpenAiSourceEvent,
              requestStartedAt: options.startedAt,
              maxEventBytes: normalizeMaxObservedStreamEventBytes(options.maxObservedStreamEventBytes),
              onTerminalEvent: diagnostics ? () => diagnostics.mark("terminal_observed_ms") : undefined
            });
        const responseState: ActiveUpstreamResponse = {
          response,
          status,
          responseChunks,
          responseBodyBytes: 0,
          responseBodyTruncated: false,
          firstTokenMs: null,
          streamObserver,
          clientStreamObserver,
          clientResponseChunks,
          clientResponseBodyBytes: 0,
          clientResponseBodyTruncated: false,
          responseTransform,
          responseTransformCompletion,
          providerStateGate,
          providerStateGateCompletion,
          clientDisconnectPhase: "none",
          responseResolutionStarted: false
        };
        activeResponse = responseState;
        const writeHeaders = () => {
          if (options.res.headersSent) return true;
          if (settled || options.res.destroyed) return false;
          try {
            for (const [name, value] of Object.entries(options.extraResponseHeaders)) {
              validateHeaderValue(name, value);
            }
            copyResponseHeaders(responseTransform?.responseHeaders ?? response.headers, options.res);
            for (const [name, value] of Object.entries(options.extraResponseHeaders)) {
              options.res.setHeader(name, value);
            }
            options.res.writeHead(status);
            return true;
          } catch (cause) {
            rejectOnce(new UpstreamRequestError(cause instanceof Error ? cause.message : "Invalid response headers.",
              responseDetails("upstream_request_error", "before_headers"), { cause }));
            return false;
          }
        };
        if (shouldWriteResponse && !providerStateGate && !writeHeaders()) return;
        if (streamObserver?.input) {
          response.pipe(streamObserver.input, { end: false });
          streamObserver.input.once("close", () => {
            // Keep retaining raw bytes when a failed decoder was the only pipe destination.
            if (!settled && !responseState.responseResolutionStarted && !shouldWriteResponse &&
              !responseTransform && !providerStateGate) response.resume();
          });
        }
        response.on("data", (chunk: Buffer) => {
          // Transport draining must not mutate a settled response or its usage.
          if (responseState.responseResolutionStarted) return;
          responseState.responseBodyBytes += chunk.byteLength;
          diagnostics?.mark("first_body_byte_ms");
          responseState.firstTokenMs ??= Math.max(0, Math.round(performance.now() - options.startedAt));
          const previousBufferedBytes = bufferedBytes;
          bufferedBytes = appendBufferedResponseChunk(
            responseChunks,
            bufferedBytes,
            chunk,
            maxBufferedResponseBytes
          );
          if (bufferedBytes - previousBufferedBytes < chunk.byteLength) {
            responseState.responseBodyTruncated = true;
          }
          if (!streamObserver?.input) streamObserver?.observe(chunk);
          if (requireCompleteResponse && responseState.responseBodyTruncated) {
            const cause = new UpstreamResponseLimitError(maxBufferedResponseBytes);
            rejectOnce(new UpstreamRequestError(cause.message, responseDetails("upstream_stream_incomplete", "before_terminal"), { cause }));
            if (options.res.headersSent) options.res.destroy();
            return;
          }
          if ((shouldDeferResponse || options.writeResponse === false) && responseState.responseBodyTruncated) {
            beginResolveUpstreamResponse();
            upstreamReq?.destroy();
            response.destroy();
          }
        });
        response.on("aborted", () => {
          if (!responseState.responseResolutionStarted) {
            handleUpstreamResponseAborted();
          }
        });
        response.on("error", (error) => {
          if (!responseState.responseResolutionStarted) {
            handleUpstreamResponseError(error);
          }
        });
        if (shouldWriteResponse) {
          if (providerStateGate) {
            const destination = responseTransform?.stream ?? options.res;
            providerStateGate.on("data", writeHeaders);
            providerStateGate.pipe(destination, { end: false });
            if (responseTransform) responseTransform.stream.pipe(options.res);
            providerStateGate.on("end", () => {
              if (providerStateGate.failure) responseTransform?.stream.destroy();
              else if (writeHeaders()) destination.end();
            });
            response.pipe(providerStateGate);
          } else if (responseTransform) {
            response.pipe(responseTransform.stream).pipe(options.res);
          } else {
            response.pipe(options.res);
          }
        } else {
          // Buffered recovery needs the same bounded classification without writing to the client.
          if (providerStateGate) response.pipe(providerStateGate).resume();
          if (responseTransform) response.pipe(responseTransform.stream);
        }

        response.on("end", () => {
          beginResolveUpstreamResponse();
        });

        function beginResolveUpstreamResponse() {
          if (responseState.responseResolutionStarted) {
            return;
          }
          responseState.responseResolutionStarted = true;
          void resolveUpstreamResponse(responseState);
        }
      }
    );

    async function resolveUpstreamResponse(responseState: ActiveUpstreamResponse) {
      if (responseState.streamObserver?.input) responseState.response.unpipe(responseState.streamObserver.input);
      const responseBody = Buffer.concat(responseState.responseChunks);
      await responseState.providerStateGateCompletion;
      if (responseState.responseTransformCompletion) {
        await responseState.responseTransformCompletion;
      }
      if (settled) return;
      const streamSummary = responseState.streamObserver
        ? await responseState.streamObserver.finish(
            responseState.clientDisconnectPhase === "after_terminal" && !responseState.response.readableEnded ? "cancel" : "eof"
          )
        : null;
      const translationError = responseState.responseTransform?.translationError ?? null;
      const clientStreamSummary = responseState.clientStreamObserver ? await responseState.clientStreamObserver.finish() : null;
      if (settled) return;
      const result: BufferedUpstreamResult = {
        status: responseState.status,
        ...(responseState.providerStateGate?.failure === "web_search" ? { deferredSearchFailure: true } :
          responseState.providerStateGate?.failure ? { deferredProviderStateFailure: responseState.providerStateGate.failure } : {}),
        errorSummary: extractResponseErrorSummary(
          responseState.status,
          responseBody,
          responseState.response.headers
        ) ?? translationError,
        responseBody,
        responseBodyBytes: responseState.responseBodyBytes,
        responseBodyTruncated: responseState.responseBodyTruncated,
        responseHeaders: responseState.response.headers,
        firstTokenMs: responseState.firstTokenMs,
        streamSummary,
        clientStreamSummary,
        clientResponseBody: responseState.responseTransform
          ? Buffer.concat(responseState.clientResponseChunks)
          : null,
        clientResponseBodyTruncated: responseState.clientResponseBodyTruncated,
        clientResponseBodyBytes: responseState.clientResponseBodyBytes,
        clientResponseHeaders: responseState.responseTransform?.responseHeaders ?? null,
        clientDisconnectPhase: responseState.clientDisconnectPhase
      };
      // Adapters can omit source events; explicit source failures still own the outcome.
      if (responseState.responseTransform && streamSummary &&
        (streamSummary.sawFailedEvent || streamSummary.sawIncompleteEvent || streamSummary.decodeError)) {
        result.errorSummary ??= streamSummary.decodeError
          ? "Upstream stream could not be decoded for completion observation."
          : options.streamProtocol === "anthropic"
            ? summarizeAnthropicStreamFailure(result)
            : summarizeOpenAiStreamFailure(result);
      }
      const afterTerminal = responseState.clientDisconnectPhase === "after_terminal" && agent !== undefined;
      const successful = afterTerminal && result.status >= 200 && result.status < 300 &&
        (options.streamProtocol === "anthropic" ? classifyAnthropicUpstreamResult(result) : classifyOpenAiUpstreamResult(result)) === "success" &&
        !streamSummary?.decodeError && !clientStreamSummary?.decodeError &&
        !clientStreamSummary?.sawFailedEvent && !clientStreamSummary?.sawIncompleteEvent;
      if (successful) diagnostics?.startDrain();
      resolveOnce(options.deferHttpErrors && result.status >= 400 && result.responseBodyTruncated
        ? buildDeferredBufferLimitResult(result) : result);
      if (afterTerminal && (!successful || !drainUpstreamResponse(agent, responseState.response,
        options.startedAt + options.timeoutMs - performance.now(), diagnostics?.finishDrain))) upstreamReq?.destroy();
    }

    function settleAfterTerminal(disconnected: "client" | "upstream"): boolean {
      const responseState = activeResponse;
      if (settled || !responseState) {
        return false;
      }
      if (responseState.providerStateGate && options.writeResponse !== false && !options.res.headersSent) return false;
      if (responseState.responseResolutionStarted) {
        if (disconnected === "client" && responseState.responseTransform) {
          // The broken sink no longer drains the adapter. Let its pending flush
          // finish so the existing resolution can observe its result or error.
          responseState.responseTransform.stream.unpipe(options.res);
          if (!responseState.clientStreamObserver?.input || responseState.clientStreamObserver.input.destroyed) responseState.responseTransform.stream.resume();
        }
        return true;
      }
      if (
        !(responseState.responseTransform?.sawTerminalEvent ??
          (responseState.clientStreamObserver ?? responseState.streamObserver)?.snapshot().sawTerminalEvent)
      ) {
        return false;
      }

      responseState.clientDisconnectPhase = disconnected === "client" ? "after_terminal" : "none";
      diagnostics?.mark("terminal_observed_ms");
      diagnostics?.closing(disconnected === "client" ? "client_after_terminal" : "upstream_after_terminal");
      responseState.responseResolutionStarted = true;
      if (responseState.providerStateGate) {
        responseState.response.unpipe(responseState.providerStateGate);
        responseState.providerStateGate.unpipe();
        responseState.providerStateGate.resume();
        responseState.providerStateGate.end();
      }
      if (responseState.responseTransform) {
        responseState.response.unpipe(responseState.responseTransform.stream);
        if (disconnected === "client") {
          responseState.responseTransform.stream.unpipe(options.res);
          if (!responseState.clientStreamObserver?.input || responseState.clientStreamObserver.input.destroyed) responseState.responseTransform.stream.resume();
        }
        if (disconnected === "client" && !responseState.response.readableEnded &&
          responseState.responseTransform.cancelAfterTerminal) {
          responseState.responseTransform.cancelAfterTerminal();
        } else responseState.responseTransform.stream.end();
      } else {
        responseState.response.unpipe(options.res);
        if (disconnected === "upstream" && options.res.headersSent && !options.res.destroyed) options.res.end();
      }
      if (disconnected === "client" && agent) responseState.response.pause();
      else upstreamReq?.destroy();
      void resolveUpstreamResponse(responseState);
      return true;
    }

    options.res.once("close", handleClientClose);
    diagnostics?.attachRequest(upstreamReq, agent !== undefined);
    options.res.once("error", handleClientError);
    upstreamReq.once("timeout", handleTimeout);
    upstreamReq.once("error", handleUpstreamRequestError);

    deadlineTimer = setTimeout(handleTimeout, remainingMs);
    options.onAttemptStarted?.();
    upstreamReq.end(options.body);
  });
}

interface ActiveUpstreamResponse {
  response: IncomingMessage;
  status: number;
  responseChunks: Buffer[];
  responseBodyBytes: number;
  responseBodyTruncated: boolean;
  firstTokenMs: number | null;
  streamObserver: ReturnType<typeof createOpenAiStreamObserver>;
  clientStreamObserver: ReturnType<typeof createOpenAiStreamObserver>;
  clientResponseChunks: Buffer[];
  clientResponseBodyBytes: number;
  clientResponseBodyTruncated: boolean;
  responseTransform: UpstreamResponseTransform | null;
  responseTransformCompletion: Promise<void> | null;
  providerStateGate: ProviderStateStreamGate<ProviderStateFailure | "web_search"> | null;
  providerStateGateCompletion: Promise<void> | null;
  clientDisconnectPhase: ClientDisconnectPhase;
  responseResolutionStarted: boolean;
}

export async function sendOpenAiUpstreamRequest(
  options: OpenAiUpstreamOptions
): Promise<BufferedUpstreamResult> {
  const retryStatuses = new Set(options.retryHttpStatuses ?? []);
  const maxStatusRetries = Math.max(0, Math.floor(options.maxHttpStatusRetries ?? 0));
  // `timeoutMs` is the budget for the whole request, not for one attempt. Passing
  // it unchanged to each of the up-to-four attempts below turned a 900 s compact
  // timeout into a connection held for an hour. `sendRecoveringResponsesRequest`
  // already spends the budget this way; the retry loop simply had not.
  const remainingTimeoutMs = () =>
    Math.max(0, options.timeoutMs - (performance.now() - options.startedAt));

  if (retryStatuses.size > 0 && maxStatusRetries > 0) {
    for (let retry = 0; retry < maxStatusRetries; retry += 1) {
      const result = await sendBufferedUpstreamRequest({
        ...options,
        deferRetryableStreamErrors: true
      });
      if (retryStatuses.has(result.status) && !result.responseBodyTruncated) {
        // Retrying with no delay hammered a rate-limited upstream up to four times
        // inside a few milliseconds, which is what a 429 explicitly asks us not to
        // do. Honour Retry-After when the upstream sent one, back off otherwise.
        await delayBeforeRetry(result.responseHeaders, retry, remainingTimeoutMs(), options.res);
        continue;
      }

      const finalResult = result.status >= 500 && result.responseBodyTruncated
        ? buildDeferredBufferLimitResult(result)
        : result;
      // ponytail: a deferred 5xx is written raw, so a non-retryable upstream
      // error (Anthropic's 529, for one) reaches a Codex client in the
      // upstream's own error shape while a retried 502 arrives translated.
      // Routing it through options.responseTransform means driving a Duplex
      // over an already-buffered body and needs a fallback for transforms that
      // only handle success shapes — worth doing only alongside a test for the
      // error path, since getting it wrong loses the error entirely.
      if (result.status >= 500 && options.writeResponse !== false && !options.deferHttpErrors) {
        writeBufferedUpstreamResult(options.res, finalResult, options.extraResponseHeaders);
      }
      return finalResult;
    }

    return sendBufferedUpstreamRequest(options);
  }

  if (options.retryEmptyStreamError !== true) {
    return sendBufferedUpstreamRequest(options);
  }

  const firstResult = await sendBufferedUpstreamRequest({
    ...options,
    deferRetryableStreamErrors: true
  });

  if (!isRetryableEmptyStreamUpstreamError(firstResult)) {
    const finalResult = firstResult.status >= 500 && firstResult.responseBodyTruncated
      ? buildDeferredBufferLimitResult(firstResult)
      : firstResult;
    if (options.writeResponse !== false && !(options.deferHttpErrors && finalResult.status >= 400) &&
      !finalResult.deferredSearchFailure && !finalResult.deferredProviderStateFailure) {
      writeBufferedUpstreamResult(options.res, finalResult, options.extraResponseHeaders);
    }
    return finalResult;
  }

  const retryResult = await sendBufferedUpstreamRequest(options);
  if (retryResult.errorSummary) {
    retryResult.errorSummary = `${retryResult.errorSummary} (retried after empty upstream stream)`;
  }

  return retryResult;
}

/**
 * Waits before the next HTTP-status retry. Two bounds matter as much as the delay
 * itself: it never outlives the request's remaining timeout budget, and a client
 * that hangs up ends the wait immediately rather than holding a socket for a
 * response nobody will read.
 */
async function delayBeforeRetry(
  headers: IncomingHttpHeaders,
  retry: number,
  remainingMs: number,
  res: ServerResponse
): Promise<void> {
  // Wall-clock, not `performance.now()`: a Retry-After can be an HTTP-date, which
  // is only comparable against the epoch.
  const retryAfterMs = parseRetryAfterMs(headers, Date.now());
  // A Retry-After the upstream actually sent wins outright, including `0` — that
  // means "retry now", and substituting our own backoff would ignore an explicit
  // instruction. Only its absence falls back to exponential.
  const backoffMs = retryAfterMs === null
    ? RETRY_BACKOFF_BASE_MS * 2 ** retry
    : Math.max(0, retryAfterMs);
  // Two separate ceilings. RETRY_BACKOFF_MAX_MS caps what a Retry-After can ask of
  // us: an upstream is free to say 3600 s, and honouring that literally would sit
  // on the connection until the request budget ran out instead of retrying. The
  // budget bound then leaves the attempt itself room to run, since sleeping away
  // the whole remainder only guarantees the retry times out.
  const waitMs = Math.min(
    backoffMs,
    RETRY_BACKOFF_MAX_MS,
    Math.max(0, remainingMs - RETRY_BACKOFF_BASE_MS)
  );
  if (waitMs <= 0) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, waitMs);
    function finish() {
      clearTimeout(timer);
      res.off("close", finish);
      resolve();
    }
    res.once("close", finish);
  });
}

function buildDeferredBufferLimitResult(result: BufferedUpstreamResult): BufferedUpstreamResult {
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

function isRetryableEmptyStreamUpstreamError(result: BufferedUpstreamResult): boolean {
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
