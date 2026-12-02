import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { runProviderStateMigration, type ProviderStateMigrationResult, type ProviderStateRecoveryTrigger } from "./provider-state-migration.js";
import type { CompileProviderStateOptions, ProviderStateFidelity } from "./provider-state-portability.js";
import type { ProviderStateRecoveryPolicy } from "./provider-state-recovery-store.js";
import { applyBufferedResponseTransform, writeBufferedUpstreamResult, type sendOpenAiUpstreamRequest, type UpstreamResponseTransform } from "./upstream-client.js";
import { MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES } from "./upstream-response-buffer.js";

export async function sendRecoveringResponsesRequest(input: {
  send: typeof sendOpenAiUpstreamRequest;
  visibleRetryMode?: "turn" | "remote_v2";
  hasConfirmedWindow?: () => boolean;
  canReplay?: () => boolean;
  req: IncomingMessage;
  res: ServerResponse;
  upstream: URL;
  startedAt: number;
  timeoutMs: number;
  timeoutMessage: string;
  requestHeaders: Record<string, string>;
  proxyUrl: string;
  canonicalBody: Buffer;
  canonicalFidelity?: ProviderStateFidelity;
  extraResponseHeaders: Record<string, string>;
  targetStateDomain: string;
  recoverCompaction?: CompileProviderStateOptions["recoverCompaction"];
  cachedPolicy?: ProviderStateRecoveryPolicy | null;
  responseTransform?: (status: number, headers: IncomingHttpHeaders) => UpstreamResponseTransform | null;
  writeResponse?: false;
  startGenericRecovery: (
    result: Awaited<ReturnType<typeof sendOpenAiUpstreamRequest>>,
    afterErrorSpecificRepair: boolean
  ) => Exclude<ProviderStateRecoveryTrigger, "explicit_400"> | null;
}): Promise<ProviderStateMigrationResult> {
  const recovery = await runProviderStateMigration({
    canonicalBody: input.canonicalBody,
    canonicalFidelity: input.canonicalFidelity,
    targetStateDomain: input.targetStateDomain,
    recoverCompaction: input.recoverCompaction,
    cachedPolicy: input.cachedPolicy,
    allowVisibleHistoryRetry: input.visibleRetryMode !== undefined,
    hasConfirmedWindow: input.hasConfirmedWindow,
    canReplay: () =>
      !input.res.headersSent &&
      !input.res.writableEnded &&
      !input.res.destroyed &&
      performance.now() - input.startedAt < input.timeoutMs &&
      (input.canReplay?.() ?? true),
    startGenericRecovery: input.startGenericRecovery,
    send: (body, strategy, priorStrategy, compiled, recoverySource) => input.send({
      req: input.req,
      res: input.res,
      upstream: input.upstream,
      startedAt: input.startedAt,
      timeoutMs: input.timeoutMs,
      timeoutMessage: input.timeoutMessage,
      requestHeaders: requestHeadersForCompiledBody(
        input.requestHeaders,
        input.canonicalBody,
        body,
        strategy === "cross_domain" ||
          (strategy === "error_400" && priorStrategy === "cross_domain")
      ),
      proxyUrl: input.proxyUrl,
      body,
      ...(input.writeResponse === false ? { writeResponse: false, requireCompleteResponse: true } : {}),
      ...(compiled.visibleHistorySeal && input.visibleRetryMode === "remote_v2" ? {
        writeResponse: false, requireCompleteResponse: true, maxBufferedResponseBytes: MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES
      } : {}),
      extraResponseHeaders: {
        ...input.extraResponseHeaders,
        ...(recoverySource ? {
          "x-compactgate-state-recovery": recoverySource,
          "x-compactgate-context-fidelity": compiled.fidelity
        } : {})
      },
      deferHttpErrors: true,
      deferProviderStateStreamErrors: true,
      responseTransform: input.responseTransform
    })
  });
  if (input.writeResponse !== false && !input.res.headersSent && (recovery.result.status >= 400 || recovery.result.deferredProviderStateFailure)) {
    await applyBufferedResponseTransform(input, recovery.result);
    writeBufferedUpstreamResult(input.res, { status: recovery.result.status,
      responseBody: recovery.result.clientResponseBody ?? recovery.result.responseBody,
      responseHeaders: recovery.result.clientResponseHeaders ?? recovery.result.responseHeaders }, { ...input.extraResponseHeaders,
      ...(recovery.unavailable ? { "x-compactgate-state-recovery": "unavailable" } : {}) });
  }
  return recovery;
}

export function requestHeadersForCompiledBody(
  canonicalHeaders: Record<string, string>,
  canonicalBody: Buffer,
  compiledBody: Buffer,
  strictCrossDomain: boolean
): Record<string, string> {
  if (compiledBody === canonicalBody && !strictCrossDomain) {
    return canonicalHeaders;
  }

  const headers = { ...canonicalHeaders };
  if (compiledBody !== canonicalBody) {
    delete headers["content-encoding"];
  }
  if (strictCrossDomain) {
    delete headers["x-codex-beta-features"];
  }
  return headers;
}
