import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { parseRetryAfterMs } from "./primary-failover-result.js";
import { sendBufferedUpstreamRequest } from "./upstream-client-buffered.js";
import {
  applyBufferedResponseTransform,
  buildDeferredBufferLimitResult,
  isRetryableEmptyStreamUpstreamError,
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_MAX_MS,
  writeBufferedUpstreamResult,
  type BufferedUpstreamResult,
  type OpenAiUpstreamOptions
} from "./upstream-client-shared.js";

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

      return finishDeferredResponse(result);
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
    return finishDeferredResponse(firstResult);
  }

  const retryResult = await sendBufferedUpstreamRequest(options);
  if (retryResult.errorSummary) {
    retryResult.errorSummary = `${retryResult.errorSummary} (retried after empty upstream stream)`;
  }

  return retryResult;

  async function finishDeferredResponse(result: BufferedUpstreamResult): Promise<BufferedUpstreamResult> {
    const finalResult = result.status >= 500 && result.responseBodyTruncated
      ? buildDeferredBufferLimitResult(result) : result;
    // Only held 5xx responses belong here; recovery owns other deferred errors.
    if (result.status >= 500 && options.writeResponse !== false && !options.deferHttpErrors) {
      await applyBufferedResponseTransform(options, finalResult);
      writeBufferedUpstreamResult(options.res, {
        status: finalResult.status,
        responseBody: finalResult.clientResponseBody ?? finalResult.responseBody,
        responseHeaders: finalResult.clientResponseHeaders ?? finalResult.responseHeaders
      }, options.extraResponseHeaders);
    }
    return finalResult;
  }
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

