import http, { validateHeaderValue, type IncomingMessage } from "node:http";
import https from "node:https";
import { finished } from "node:stream/promises";
import { copyResponseHeaders } from "./http-utils.js";
import {
  createAnthropicStreamObserver,
  createOpenAiStreamObserver
} from "./upstream-openai-stream.js";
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
import { ProviderStateStreamGate } from "./provider-state-stream.js";
import { classifyProviderStateFailure, type ProviderStateFailure } from "./provider-state-errors.js";
import type { ClientDisconnectPhase } from "../shared/types.js";
import { isUnsupportedWebSearchError } from "./web-search-capabilities.js";
import {
  buildDeferredBufferLimitResult,
  classifyAnthropicUpstreamResult,
  classifyOpenAiUpstreamResult,
  summarizeAnthropicStreamFailure,
  summarizeOpenAiStreamFailure,
  UpstreamRequestError,
  type BufferedUpstreamOptions,
  type BufferedUpstreamResult,
  type UpstreamFailureDetails,
  type UpstreamFailureKind,
  type UpstreamResponseTransform
} from "./upstream-client-shared.js";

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
          ? new ProviderStateStreamGate<ProviderStateFailure | "web_search" | "search_error">(
              response.headers, responseTransform?.sourceStreamProtocol === "codex",
              options.deferSearchStreamErrors ? {
                protocol: options.streamProtocol ?? "openai",
                classify: error => {
                  if (isUnsupportedWebSearchError(400, error)) return "web_search";
                  const state = options.deferProviderStateStreamErrors
                    ? classifyProviderStateFailure(400, Buffer.from(JSON.stringify({ error }))) : null;
                  if (state) return state;
                  return options.deferAnySearchStreamErrors ? "search_error" : null;
                }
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
          responseState.providerStateGate?.failure === "search_error" ? { deferredSearchError: true } :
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
  providerStateGate: ProviderStateStreamGate<ProviderStateFailure | "web_search" | "search_error"> | null;
  providerStateGateCompletion: Promise<void> | null;
  clientDisconnectPhase: ClientDisconnectPhase;
  responseResolutionStarted: boolean;
}

