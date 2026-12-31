import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type {
  ClaudeScene,
  ClientDisconnectPhase,
  GenerationSample,
  CompactResponseNormalizeReason,
  CompactResponseSyntheticSource,
  OpenAiCompactionMode,
  OpenAiRequestDetectionSource,
  ProviderStatePortabilityLog,
  RequestDecisionTrace,
  RequestTransport,
  RouteKind,
  StreamOutcome,
  WebSearchRecoveryLog
} from "../shared/types.js";
import type { OpenAiStreamSummary } from "./upstream-openai-stream.js";
import type { DebugCaptureWriter } from "./debug-capture.js";
import { serializeHeaders } from "./debug-capture.js";
import { endpointFromPath, sendJson } from "./http-utils.js";
import { localRejectionError, localRejectionRetryAfter } from "./local-rejection.js";
import type { RequestLogger } from "./logger.js";
import {
  addLog,
  emptyUsageMetrics,
  persistCapture,
  storedPathForUrl
} from "./proxy-support.js";
import { redactRouteUrl } from "../shared/route-url.js";
import { StudioEventBroadcaster } from "./studio-events.js";
import { CODEX_PROTOCOL_LOG_LIMIT } from "./codex-version.js";
import type { CodexVersionMonitor } from "./codex-version.js";
import type {
  RequestMetadata,
  TokenUsageMetrics
} from "./usage.js";
import { extractResponseUsage, hasTokenUsage } from "./usage.js";
import { mergeUsage } from "./usage-merge.js";
import { reportedTotal } from "./usage-types.js";
import { buildCompactionDiagnostics } from "./compaction-diagnostics.js";
import { readResponseId } from "./primary-failover-result.js";
import { responseAccountFailure } from "./usage-error.js";
import { parseJsonRecord } from "./usage-utils.js";

function serializeObservedBody(writer: DebugCaptureWriter, body: Buffer, byteLength?: number, truncated = false) {
  const serialized = writer.serializeBody(body);
  return { ...serialized, byte_length: byteLength ?? serialized.byte_length, truncated: truncated || serialized.truncated };
}

export interface OpenAiProxyTransactionState {
  clientResponseStatus?: number;
  responseId: string | null;
  responseBodyBytes?: number;
  clientResponseBodyBytes?: number;
  clientResponseBodyTruncated?: boolean;
  status: number;
  upstreamStatus: number | null;
  streamTerminalEvent: string | null;
  clientDisconnectPhase: ClientDisconnectPhase;
  streamOutcome: StreamOutcome | null;
  streamOversizedEventCount: number;
  responseBodyTruncated: boolean;
  errorSummary: string | null;
  accountFailure?: "auth" | "quota" | null;
  webSearchRecovery?: WebSearchRecoveryLog | null;
  rawBody: Buffer;
  upstreamBody: Buffer;
  responseBody: Buffer;
  responseHeaders: IncomingHttpHeaders;
  clientResponseBody: Buffer | null;
  clientResponseHeaders: IncomingHttpHeaders | null;
  requestHeaders: Record<string, string>;
  requestMetadata: RequestMetadata | null;
  requestType: RequestTransport;
  firstTokenMs: number | null;
  usage: TokenUsageMetrics;
  generationSample: GenerationSample | null;
  sourceModel: string | null;
  targetModel: string | null;
  responseModel: string | null;
  compactBridgeReplacements: number;
  compactResponseNormalized: boolean;
  compactResponseNormalizeReason: CompactResponseNormalizeReason | null;
  compactResponseSyntheticSource: CompactResponseSyntheticSource | null;
  sensitiveHeaderNames: string[];
}

export interface OpenAiProxyUpstreamResult {
  responseBodyBytes?: number;
  clientResponseBodyBytes?: number;
  clientResponseBodyTruncated?: boolean;
  status: number;
  errorSummary: string | null;
  responseBody: Buffer;
  responseBodyTruncated: boolean;
  responseHeaders: IncomingHttpHeaders;
  firstTokenMs: number | null;
  clientDisconnectPhase: ClientDisconnectPhase;
  streamSummary: OpenAiStreamSummary | null;
  clientStreamSummary?: OpenAiStreamSummary | null;
  clientResponseBody?: Buffer | null;
  clientResponseHeaders?: IncomingHttpHeaders | null;
}

export interface OpenAiProxyTransactionInput {
  clientResponseStatus?: number;
  compactResponseItemCount?: number;
  responseBodyBytes?: number;
  clientResponseBodyBytes?: number;
  clientResponseBodyTruncated?: boolean;
  logger: RequestLogger;
  captureWriter: DebugCaptureWriter;
  studioEvents: StudioEventBroadcaster;
  codexVersionMonitor?: CodexVersionMonitor;
  req: IncomingMessage;
  url: URL;
  route: RouteKind;
  compactionMode?: OpenAiCompactionMode | null;
  compactionDetectionSource?: OpenAiRequestDetectionSource | null;
  status: number;
  upstreamStatus?: number | null;
  streamTerminalEvent?: string | null;
  clientDisconnectPhase?: ClientDisconnectPhase;
  streamOutcome?: StreamOutcome | null;
  streamOversizedEventCount?: number;
  upstreamResponseTruncated?: boolean;
  startedAt: number;
  startedAtIso: string;
  requestMetadata: RequestMetadata | null;
  requestType: RequestTransport;
  upstream: URL;
  requestId: string;
  sourceModel: string | null;
  targetModel: string | null;
  responseModel?: string | null;
  firstTokenMs: number | null;
  usage: TokenUsageMetrics;
  generationSample?: GenerationSample | null;
  errorSummary: string | null;
  accountFailure?: "auth" | "quota" | null;
  providerStatePortability?: ProviderStatePortabilityLog | null;
  webSearchRecovery?: WebSearchRecoveryLog | null;
  claudeScene?: ClaudeScene | null;
  profileId?: string | null;
  profileName?: string | null;
  decisionTrace?: RequestDecisionTrace | null;
  compactBridgeReplacements: number;
  rawBody: Buffer;
  requestHeaders: Record<string, string>;
  upstreamBody: Buffer;
  responseBody: Buffer;
  responseHeaders: IncomingHttpHeaders;
  clientResponseBody: Buffer | null;
  clientResponseHeaders: IncomingHttpHeaders | null;
  persistBody: boolean;
  keyName: string | null;
  compactResponseNormalized: boolean;
  compactResponseNormalizeReason: CompactResponseNormalizeReason | null;
  compactResponseSyntheticSource: CompactResponseSyntheticSource | null;
  sensitiveHeaderNames?: string[];
}

export function createOpenAiProxyTransactionState(): OpenAiProxyTransactionState {
  return {
    responseId: null,
    status: 502,
    upstreamStatus: null,
    streamTerminalEvent: null,
    clientDisconnectPhase: "none",
    streamOutcome: null,
    streamOversizedEventCount: 0,
    responseBodyTruncated: false,
    errorSummary: null,
    webSearchRecovery: null,
    rawBody: Buffer.alloc(0),
    upstreamBody: Buffer.alloc(0),
    responseBody: Buffer.alloc(0),
    responseHeaders: {},
    clientResponseBody: null,
    clientResponseHeaders: null,
    requestHeaders: {},
    requestMetadata: null,
    requestType: "http",
    firstTokenMs: null,
    generationSample: null,
    usage: emptyUsageMetrics(),
    sourceModel: null,
    targetModel: null,
    responseModel: null,
    compactBridgeReplacements: 0,
    compactResponseNormalized: false,
    compactResponseNormalizeReason: null,
    compactResponseSyntheticSource: null,
    sensitiveHeaderNames: []
  };
}

export function sendTransactionJson(state: OpenAiProxyTransactionState, res: ServerResponse, payload: unknown): void {
  const body = sendJson(res, state.status, payload);
  if (!body) return;
  state.clientResponseStatus = res.statusCode;
  state.clientResponseBody = body;
  state.clientResponseBodyBytes = body.byteLength;
  state.clientResponseBodyTruncated = false;
  state.clientResponseHeaders = Object.fromEntries(Object.entries(res.getHeaders())
    .map(([name, value]) => [name, typeof value === "number" ? String(value) : value]));
}

/**
 * Answer a locally failed request with the shared rejection shape: structured
 * error plus `Retry-After` while headers are unsent, otherwise tear down the
 * half-written response stream.
 */
export function sendLocalRejection(
  state: OpenAiProxyTransactionState,
  res: ServerResponse,
  error: unknown,
  requestId: string
): void {
  const errorSummary = state.errorSummary ?? "";
  if (!res.headersSent) {
    const retryAfter = localRejectionRetryAfter(error);
    if (retryAfter !== null) res.setHeader("retry-after", retryAfter);
    sendTransactionJson(state, res, {
      error: localRejectionError(error, errorSummary),
      request_id: requestId
    });
    return;
  }
  res.destroy(error instanceof Error ? error : new Error(errorSummary));
}

export function applyOpenAiProxyUpstreamResult(
  state: OpenAiProxyTransactionState,
  result: OpenAiProxyUpstreamResult
): void {
  const streamSummary = result.clientStreamSummary ?? result.streamSummary;
  state.status = result.status;
  state.upstreamStatus = result.status;
  state.streamTerminalEvent = streamSummary?.terminalEvent ?? null;
  state.clientDisconnectPhase = result.clientDisconnectPhase;
  state.streamOversizedEventCount = streamSummary?.oversizedEventCount ?? 0;
  state.responseBodyTruncated = result.responseBodyTruncated;
  state.responseId = result.streamSummary?.responseId ?? readResponseId(result);
  state.responseModel = result.streamSummary?.responseModel ?? state.responseModel;
  state.errorSummary = result.errorSummary;
  state.accountFailure = extractUpstreamAccountFailure(result);
  state.responseBody = result.responseBody;
  state.responseBodyBytes = result.responseBodyBytes;
  state.clientResponseBodyBytes = result.clientResponseBodyBytes;
  state.clientResponseBodyTruncated = result.clientResponseBodyTruncated;
  state.responseHeaders = result.responseHeaders;
  state.clientResponseBody = result.clientResponseBody ?? null;
  state.clientResponseHeaders = result.clientResponseHeaders ?? null;
  state.firstTokenMs = result.firstTokenMs;
  // The source sample owns its token count; translated client usage must not replace it.
  state.generationSample = result.streamSummary?.generationSample ?? null;
}

export function extractUpstreamAccountFailure(
  result: Pick<OpenAiProxyUpstreamResult, "responseBodyTruncated" | "streamSummary" | "responseBody" | "responseHeaders">
): "auth" | "quota" | null {
  if (result.streamSummary) return result.streamSummary.accountFailure ?? null;
  return result.responseBodyTruncated ? null
    : responseAccountFailure(parseJsonRecord(result.responseBody, result.responseHeaders));
}

export function extractUpstreamUsage(
  result: Pick<OpenAiProxyUpstreamResult, "responseBodyTruncated" | "streamSummary" | "responseBody" | "responseHeaders">
): TokenUsageMetrics {
  // A retained prefix is older than the incremental observation, not a final reading.
  return result.responseBodyTruncated
    ? result.streamSummary?.usage ?? emptyUsageMetrics()
    : mergeUsage(result.streamSummary?.usage ?? null, extractResponseUsage(result.responseBody, result.responseHeaders));
}

export function extractProxyUsage(
  result: OpenAiProxyUpstreamResult,
  responseWasTransformed: boolean
): TokenUsageMetrics {
  const sourceUsage = extractUpstreamUsage(result);
  // A partial source cannot justify the zeroes required by some client envelopes.
  if (!responseWasTransformed || result.errorSummary || sourceUsage.inputTokens === null || sourceUsage.outputTokens === null) return sourceUsage;
  const clientUsage = result.clientResponseBodyTruncated
    ? result.clientStreamSummary?.usage ?? emptyUsageMetrics()
    : mergeUsage(result.clientStreamSummary?.usage ?? null, extractResponseUsage(
        result.clientResponseBody!, result.clientResponseHeaders!
      ));
  // Keep the translated cache dialect as a unit, but never infer the upstream total from it.
  return hasTokenUsage(clientUsage)
    ? { ...clientUsage, totalTokens: sourceUsage.totalTokens, [reportedTotal]: sourceUsage[reportedTotal] }
    : sourceUsage;
}

/**
 * The upstream-failure fields this module copies onto transaction state.
 * Structurally satisfied by `UpstreamRequestError.details`, but spelled out here
 * because this module sits below upstream-client.ts and must not import it (see
 * test/architecture-boundaries.test.ts).
 */
export interface UpstreamFailureTransactionDetails {
  responseBodyBytes?: number;
  status: number | null;
  responseBody: Buffer;
  responseBodyTruncated: boolean;
  responseHeaders: IncomingHttpHeaders;
  firstTokenMs: number | null;
  streamSummary: OpenAiStreamSummary | null;
  clientDisconnectPhase: ClientDisconnectPhase;
  kind: StreamOutcome;
}

/** Copies upstream failure details onto transaction state. */
export function applyUpstreamFailureToTransaction(
  state: OpenAiProxyTransactionState,
  details: UpstreamFailureTransactionDetails
): void {
  state.upstreamStatus = details.status;
  state.responseBody = details.responseBody;
  state.responseBodyBytes = details.responseBodyBytes;
  state.responseHeaders = details.responseHeaders;
  state.firstTokenMs = details.firstTokenMs;
  state.generationSample = null;
  state.streamTerminalEvent = details.streamSummary?.terminalEvent ?? null;
  state.accountFailure = extractUpstreamAccountFailure(details);
  state.clientDisconnectPhase = details.clientDisconnectPhase;
  state.streamOversizedEventCount = details.streamSummary?.oversizedEventCount ?? 0;
  state.responseBodyTruncated = details.responseBodyTruncated;
  state.responseId = details.streamSummary?.responseId ?? null;
  state.responseModel = details.streamSummary?.responseModel ?? state.responseModel;
  state.usage = details.streamSummary?.usage ?? state.usage;
  state.streamOutcome = details.kind === "client_cancel"
    ? details.clientDisconnectPhase === "after_terminal"
      ? "client_cancel_after_terminal"
      : "client_cancel"
    : details.kind;
}

/** Input fields `finalizeFromTransaction` derives from transaction state. */
type TransactionDerivedField =
  | "clientResponseStatus"
  | "status"
  | "upstreamStatus"
  | "streamTerminalEvent"
  | "clientDisconnectPhase"
  | "streamOutcome"
  | "streamOversizedEventCount"
  | "upstreamResponseTruncated"
  | "requestMetadata"
  | "requestType"
  | "sourceModel"
  | "targetModel"
  | "responseModel"
  | "firstTokenMs"
  | "generationSample"
  | "usage"
  | "errorSummary"
  | "accountFailure"
  | "webSearchRecovery"
  | "compactBridgeReplacements"
  | "rawBody"
  | "requestHeaders"
  | "upstreamBody"
  | "responseBody"
  | "responseHeaders"
  | "clientResponseBody"
  | "clientResponseHeaders"
  | "compactResponseNormalized"
  | "compactResponseNormalizeReason"
  | "compactResponseSyntheticSource"
  | "sensitiveHeaderNames";

export type FinalizeFromTransactionInput =
  Omit<OpenAiProxyTransactionInput, TransactionDerivedField>
  & Partial<OpenAiProxyTransactionInput>;

/**
 * Finalizes a proxy transaction, projecting the shared transaction-state fields
 * onto the log/capture input. Anything passed in `overrides` wins, so callers
 * only spell out their per-route fields (route, compaction mode, url, ...) plus
 * any state field that needs a different value. Provider-state diagnostics
 * remain owned by the route.
 */
export function finalizeFromTransaction(
  transaction: OpenAiProxyTransactionState,
  overrides: FinalizeFromTransactionInput
): Promise<void> {
  return finalizeOpenAiProxyTransaction({
    clientResponseStatus: transaction.clientResponseStatus,
    status: transaction.status,
    upstreamStatus: transaction.upstreamStatus,
    streamTerminalEvent: transaction.streamTerminalEvent,
    clientDisconnectPhase: transaction.clientDisconnectPhase,
    streamOutcome: transaction.streamOutcome,
    streamOversizedEventCount: transaction.streamOversizedEventCount,
    upstreamResponseTruncated: transaction.responseBodyTruncated,
    responseBodyBytes: transaction.responseBodyBytes,
    clientResponseBodyBytes: transaction.clientResponseBodyBytes,
    clientResponseBodyTruncated: transaction.clientResponseBodyTruncated,
    requestMetadata: transaction.requestMetadata,
    requestType: transaction.requestType,
    sourceModel: transaction.sourceModel,
    targetModel: transaction.targetModel,
    responseModel: transaction.responseModel,
    firstTokenMs: transaction.firstTokenMs,
    generationSample: transaction.generationSample,
    usage: transaction.usage,
    errorSummary: transaction.errorSummary,
    accountFailure: transaction.accountFailure,
    webSearchRecovery: transaction.webSearchRecovery,
    compactBridgeReplacements: transaction.compactBridgeReplacements,
    rawBody: transaction.rawBody,
    requestHeaders: transaction.requestHeaders,
    upstreamBody: transaction.upstreamBody,
    responseBody: transaction.responseBody,
    responseHeaders: transaction.responseHeaders,
    clientResponseBody: transaction.clientResponseBody,
    clientResponseHeaders: transaction.clientResponseHeaders,
    compactResponseNormalized: transaction.compactResponseNormalized,
    compactResponseNormalizeReason: transaction.compactResponseNormalizeReason,
    compactResponseSyntheticSource: transaction.compactResponseSyntheticSource,
    sensitiveHeaderNames: transaction.sensitiveHeaderNames,
    ...overrides
  });
}

export async function finalizeOpenAiProxyTransaction(input: OpenAiProxyTransactionInput): Promise<void> {
  const completedAtIso = new Date().toISOString();
  const captureEnabled = input.captureWriter.isEnabled();
  const endpoint = input.requestMetadata?.endpoint ?? endpointFromPath(input.url.pathname);
  // Token-count endpoints return prompt estimates, not generation usage.
  // Apply this at settlement so failure paths cannot record estimates either.
  const tokenCountOnly = endpoint === "/messages/count_tokens" || endpoint === "/responses/input_tokens";
  const usage = tokenCountOnly ? emptyUsageMetrics() : input.usage;
  const compactionDiagnostics = input.compactionMode
    ? buildCompactionDiagnostics({
        mode: input.compactionMode,
        requestBody: input.rawBody,
        requestHeaders: input.req.headers,
        responseBody: input.clientResponseBody ?? input.responseBody,
        responseItemCount: input.compactResponseItemCount,
        responseHeaders: input.clientResponseHeaders ?? input.responseHeaders
      })
    : null;
  const logEntry = addLog(input.logger, {
    route: input.route,
    compactionMode: input.compactionMode ?? null,
    compactionDetectionSource: input.compactionDetectionSource ?? null,
    req: input.req,
    url: input.url,
    status: input.status,
    upstreamStatus: input.upstreamStatus,
    streamTerminalEvent: input.streamTerminalEvent,
    clientDisconnectPhase: input.clientDisconnectPhase,
    streamOutcome: input.streamOutcome,
    streamOversizedEventCount: input.streamOversizedEventCount,
    upstreamResponseTruncated: input.upstreamResponseTruncated,
    startedAt: input.startedAt,
    startedAtIso: input.startedAtIso,
    completedAtIso,
    endpoint,
    requestType: input.requestType,
    reasoningEffort: input.requestMetadata?.reasoningEffort ?? null,
    requestSummary: input.requestMetadata?.requestSummary ?? null,
    incomingRequestBody: input.rawBody,
    upstreamRequestBody: input.upstreamBody,
    upstreamRequestHeaders: input.requestHeaders,
    upstreamResponseBody: input.responseBody,
    clientResponseBodyTruncated: input.clientResponseBodyTruncated,
    upstreamResponseHeaders: input.responseHeaders,
    clientResponseBody: input.clientResponseBody,
    clientResponseHeaders: input.clientResponseHeaders,
    persistBody: input.persistBody,
    upstreamHost: input.upstream.host,
    keyName: input.keyName ?? null,
    requestId: input.requestId,
    sourceModel: input.sourceModel,
    targetModel: input.targetModel,
    responseModel: input.responseModel,
    firstTokenMs: input.firstTokenMs,
    generationSample: !tokenCountOnly && input.status >= 200 && input.status < 300 &&
      input.streamOutcome === "success" && !input.errorSummary ? input.generationSample ?? null : null,
    usage,
    errorSummary: input.errorSummary,
    accountFailure: input.accountFailure ?? null,
    providerStatePortability: input.providerStatePortability ?? null,
    webSearchRecovery: input.webSearchRecovery ?? null,
    claudeScene: input.claudeScene ?? null,
    profileId: input.profileId ?? null,
    profileName: input.profileName ?? null,
    decisionTrace: input.decisionTrace ?? null,
    compactResponseNormalized: input.compactResponseNormalized,
    compactResponseNormalizeReason: input.compactResponseNormalizeReason,
    compactResponseSyntheticSource: input.compactResponseSyntheticSource,
    compactionDiagnostics,
    capturePath: null,
    captureStatus: captureEnabled ? "pending" : "none"
  });
  const codexStatus = input.compactionMode && input.codexVersionMonitor
    ? input.codexVersionMonitor.snapshot(
        input.logger.recentLogs({ route: "compact", limit: CODEX_PROTOCOL_LOG_LIMIT })
      )
    : undefined;
  input.studioEvents.broadcastLog(logEntry, "insert", codexStatus);

  if (!captureEnabled) {
    return;
  }

  let captureRegistered = false;
  const capturePath = await persistCapture(
    input.captureWriter,
    () => ({
      request_id: input.requestId,
      time: input.startedAtIso,
      completed_at: completedAtIso,
      route: input.route,
      compaction_mode: input.compactionMode ?? null,
      compaction_detection_source: input.compactionDetectionSource ?? null,
      method: input.req.method ?? "GET",
      path: storedPathForUrl(input.url),
      upstream_url: redactRouteUrl(input.upstream).toString(),
      upstream_host: input.upstream.host,
      source_model: input.sourceModel,
      target_model: input.targetModel,
      response_model: logEntry.response_model,
      response_model_source: logEntry.response_model_source,
      compact_bridge_replacements: input.compactBridgeReplacements,
      compact_response_normalized: input.compactResponseNormalized,
      compact_response_normalize_reason: input.compactResponseNormalizeReason,
      compact_response_synthetic_source: input.compactResponseSyntheticSource,
      compaction_diagnostics: compactionDiagnostics,
      upstream_status: input.upstreamStatus ?? null,
      stream_terminal_event: input.streamTerminalEvent ?? null,
      client_disconnect_phase: input.clientDisconnectPhase ?? "none",
      stream_outcome: input.streamOutcome ?? null,
      stream_oversized_event_count: input.streamOversizedEventCount ?? 0,
      upstream_response_truncated: input.upstreamResponseTruncated ?? false,
      incoming_request: {
        headers: serializeHeaders(input.req.headers, input.sensitiveHeaderNames),
        body: input.captureWriter.serializeBody(input.rawBody)
      },
      upstream_request: {
        headers: serializeHeaders(input.requestHeaders, input.sensitiveHeaderNames),
        body: input.captureWriter.serializeBody(input.upstreamBody)
      },
      upstream_response: {
        status: input.upstreamStatus ?? input.status,
        headers: serializeHeaders(input.responseHeaders, input.sensitiveHeaderNames),
        body: serializeObservedBody(input.captureWriter, input.responseBody, input.responseBodyBytes, input.upstreamResponseTruncated)
      },
      client_response: input.clientResponseBody
        ? {
            status: input.clientResponseStatus ?? input.upstreamStatus ?? input.status,
            headers: serializeHeaders(input.clientResponseHeaders ?? {}, input.sensitiveHeaderNames),
            body: serializeObservedBody(input.captureWriter, input.clientResponseBody, input.clientResponseBodyBytes, input.clientResponseBodyTruncated)
          }
        : null
    }),
    (writtenPath) => {
      input.logger.updateCapture(input.requestId, writtenPath, "present");
      captureRegistered = true;
    }
  );

  if (!captureRegistered) {
    input.logger.updateCapture(
      input.requestId,
      capturePath,
      capturePath ? "present" : "none"
    );
  }
  const updatedLog = input.logger.getByRequestId(input.requestId);
  if (updatedLog.status === "found") {
    input.studioEvents.broadcastLog(updatedLog.entry, "update");
  }
}
