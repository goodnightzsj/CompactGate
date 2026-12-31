/**
 * OpenAI compact request flow: planning, response dedupe cache, provider-state
 * recovery, bridge storage and settlement. Extracted from `openai-proxy.ts`;
 * behavior is unchanged.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CompactGateConfig, ProviderStatePortabilityLog, RouteKind } from "../shared/types.js";
import { AdmissionError } from "./admission-queue.js";
import {
  traceAdmissionAdmitted,
  traceAdmissionRejected,
  traceAdmissionStale,
  traceAdmissionWaiting
} from "./admission-trace.js";
import { ConfigError } from "./config.js";
import { KeyRateLimitError } from "./rate-limit.js";
import { traceRateLimitRejected } from "./rate-limit-trace.js";
import { ModelAccessDeniedError } from "./model-access.js";
import { enabledApiKeyPool, upstreamResourceHeaderIdentity } from "./credentials.js";
import { prepareOAuthRequest } from "./oauth-transport.js";
import { waitForRequestPreparation } from "./request-preparation.js";
import { parseJsonRecord, RequestBodyTooLargeError, readRawBody, summaryForError } from "./http-utils.js";
import { parseJsonRecord as parseResponseJson } from "./usage-utils.js";
import { primaryRouteRequestContextFromBody, type PrimaryRouteSelection } from "./primary-failover.js";
import { buildCompactOpenAiProxyPlan } from "./openai-proxy-plan.js";
import { applyOpenAiProxyUpstreamResult, applyUpstreamFailureToTransaction, createOpenAiProxyTransactionState, finalizeFromTransaction, sendTransactionJson } from "./openai-proxy-transaction.js";
import { type OpenAiRequestClassification } from "./routing.js";
import { type ServerRuntime } from "./server-runtime.js";
import { recordTraceResult, traceErrorSummary } from "./decision-trace.js";
import { normalizeCompactResponse } from "./compact-response-normalizer.js";
import { extractRequestMetadata, responseTransport, type RequestMetadata } from "./usage.js";
import { sendOpenAiUpstreamRequest, UpstreamRequestError, writeBufferedUpstreamResult } from "./upstream-client.js";
import { ProtocolConversionError } from "./protocol-conversion.js";
import { DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES, MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES } from "./upstream-response-buffer.js";
import { analyzeProviderState } from "./provider-state-portability.js";
import { requestHeadersForCompiledBody, sendRecoveringResponsesRequest } from "./provider-state-request.js";
import { providerStateConversationHash } from "./provider-state-binding.js";
import { stateDomainForPrimary } from "./provider-state-domain.js";
import { rememberProviderCheckpoint, restoreProviderCheckpoint } from "./provider-state-checkpoints.js";
import { createOpenAiStreamObserver } from "./upstream-openai-stream.js";
import { applyCachedCompactResponse, applyClientResult, buildProviderStatePortabilityLog, compactionResponseHeaders, pickResponseTransform, requestProfileResponseHeaders, selectionReasonLabel, syncScheduledPrimaryProfile, type OpenAiRequestScope } from "./openai-proxy-shared.js";

export async function proxyCompactRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  config: CompactGateConfig,
  runtime: ServerRuntime,
  scope: OpenAiRequestScope,
  classification: Extract<OpenAiRequestClassification, { route: "compact" }>,
  prepared?: {
    rawBody: Buffer;
    requestMetadata: RequestMetadata;
  }
): Promise<void> {
  const { configStore, logger, captureWriter, compactionBridge, studioEvents, primaryFailover, codexVersionMonitor, clientIdentity } = runtime;
  const { requestId, startedAtIso, startedAt, checkpointGeneration, requestProfile, pendingSyncs, trace } = scope;
  const route: RouteKind = "compact";
  let compactResponseItemCount: number | undefined;
  let configRevision = configStore.revision;
  let upstream = new URL(config.compact.base_url);
  let attemptedUpstream = false;
  // Public error status distinguishes preparation from transport, including preflight.
  let invokedTransport = false;
  let primarySelection: PrimaryRouteSelection | null = null;
  let providerStatePortability: ProviderStatePortabilityLog | null = null;
  const transaction = createOpenAiProxyTransactionState();

  try {
    transaction.rawBody = prepared?.rawBody ?? await waitForRequestPreparation(signal => readRawBody(req, undefined, signal), {
      req, res, startedAt, timeoutMs: config.timeouts.compact_ms, timeoutMessage: "Compact request timed out while reading its body."
    });
    // Covers both direct /compact requests and primary's local-compact handoff.
    if (!requestProfile) {
      config = configStore.get();
      configRevision = configStore.revision;
    }
    transaction.requestMetadata = prepared?.requestMetadata ?? extractRequestMetadata(url.pathname, transaction.rawBody);
    transaction.requestType = transaction.requestMetadata.requestType;
    trace.add("route", "route_classified", `路由 compact（${classification.compactionMode}）`, {
      route: "compact",
      compaction_mode: classification.compactionMode,
      detection_source: classification.detectionSource,
      path: url.pathname,
      method: req.method ?? "GET"
    });
    runtime.liveRequests.annotate(requestId, { route: "compact" });
    const conversationHash = providerStateConversationHash(primaryRouteRequestContextFromBody(transaction.rawBody, req.headers));
    let selectedPrimary: PrimaryRouteSelection | null = null;
    let plan: ReturnType<typeof buildCompactOpenAiProxyPlan>;
    for (;;) {
      if (!requestProfile) {
        config = configStore.get();
        configRevision = configStore.revision;
      }
      selectedPrimary = !requestProfile && config.compact.upstream_mode === "primary"
        ? primaryFailover.preview(
            config,
            primaryRouteRequestContextFromBody(
              transaction.rawBody,
              req.headers,
              transaction.requestMetadata.endpoint,
              "compact",
              req.method
            )
          )
        : null;
      if (selectedPrimary?.reason === "model_not_available") {
        throw new ModelAccessDeniedError(
          selectedPrimary.modelAccessError ?? "Model is not allowed by the configured model access policy.",
          null
        );
      }
      plan = buildCompactOpenAiProxyPlan({
        config: selectedPrimary?.config ?? config,
        url,
        headers: req.headers,
        rawBody: transaction.rawBody,
        nativeCompaction: classification.compactionMode === "remote_v1",
        clientIdentity,
        restoreCompaction: conversationHash ? body => restoreProviderCheckpoint(logger.providerStateRecovery,
          conversationHash, body, config.primary_failover.state_recovery_retention_hours ?? 0) : undefined,
        skipModelAccessCheck: Boolean(selectedPrimary)
      });
      if (!selectedPrimary) break;
      const candidate = selectedPrimary;
      if (!candidate.keyAdmission) {
        try {
          primaryFailover.reserveSelection(candidate, config.primary_failover.auto_schedule);
        } catch (error) {
          if (error instanceof KeyRateLimitError) {
            traceRateLimitRejected(trace, { id: candidate.keyId, label: candidate.keyLabel }, error);
          }
          throw error;
        }
        break;
      }
      const admissionKey = { id: candidate.keyId, label: candidate.keyLabel, policy: candidate.keyAdmission };
      traceAdmissionWaiting(trace, admissionKey);
      const admissionStarted = performance.now();
      let outcome: "acquired" | "stale";
      try {
        outcome = await waitForRequestPreparation(
          signal => primaryFailover.admitSelection(candidate, config.primary_failover.auto_schedule, {
            signal,
            remainingMs: plan.timeoutMs - (performance.now() - startedAt)
          }),
          {
            req,
            res,
            startedAt,
            // The gate enforces the precise remaining budget; the outer timer is a safety net.
            timeoutMs: plan.timeoutMs + 1_000,
            timeoutMessage: "Compact request timed out while waiting for admission."
          }
        );
      } catch (error) {
        if (error instanceof AdmissionError) {
          traceAdmissionRejected(trace, admissionKey, error, Math.max(0, Math.round(performance.now() - admissionStarted)));
        } else if (error instanceof KeyRateLimitError) {
          traceRateLimitRejected(trace, { id: candidate.keyId, label: candidate.keyLabel }, error);
        }
        throw error;
      }
      const waitMs = Math.max(0, Math.round(performance.now() - admissionStarted));
      if (outcome === "acquired") {
        traceAdmissionAdmitted(trace, admissionKey, waitMs);
        break;
      }
      traceAdmissionStale(trace, admissionKey, waitMs);
    }
    if (selectedPrimary) {
      primarySelection = selectedPrimary;
      await waitForRequestPreparation(() => {
        const sync = syncScheduledPrimaryProfile({ configRevision, runtime, primarySelection });
        pendingSyncs.push(sync);
        return sync;
      }, { req, res, startedAt, timeoutMs: plan.timeoutMs, timeoutMessage: plan.timeoutMessage });
    }
    upstream = plan.upstream;
    runtime.liveRequests.annotate(requestId, {
      profile_id: selectedPrimary?.profileId ?? requestProfile?.profileId ?? null,
      upstream_host: plan.upstream.host,
      phase: "preparing"
    });
    const selectedConfig = selectedPrimary?.config ?? config;
    const oauthProvider = await prepareOAuthRequest(
      selectedConfig.compact.upstream_mode === "primary" ? selectedConfig.primary : selectedConfig.compact,
      configStore.oauth, plan, req.method,
      { req, res, startedAt, timeoutMs: plan.timeoutMs, timeoutMessage: plan.timeoutMessage }
    );
    if (res.destroyed) throw new ConfigError("Client disconnected during OAuth preparation.", 499);
    transaction.sourceModel = plan.sourceModel;
    transaction.targetModel = plan.targetModel;
    transaction.upstreamBody = plan.upstreamBody;
    transaction.requestHeaders = plan.requestHeaders;
    transaction.sensitiveHeaderNames = plan.sensitiveHeaderNames;
    transaction.compactBridgeReplacements = plan.compactBridgeReplacements;
    if (requestProfile) {
      trace.add("profile", "explicit_profile",
        `显式档案 ${requestProfile.profileName ?? requestProfile.profileId}`, {
          profile_id: requestProfile.profileId,
          profile_name: requestProfile.profileName,
          source: requestProfile.source
        });
    } else if (selectedPrimary?.profileId) {
      trace.add("profile", "profile_selected",
        `选择档案 ${selectedPrimary.profileName ?? selectedPrimary.profileId}：${selectionReasonLabel(selectedPrimary.reason)}`, {
          profile_id: selectedPrimary.profileId,
          profile_name: selectedPrimary.profileName,
          key_id: selectedPrimary.keyId,
          key_label: selectedPrimary.keyLabel,
          reason: selectedPrimary.reason ?? null,
          ...(selectedPrimary.skipped?.length ? {
            skipped: selectedPrimary.skipped
              .map((item) => `${item.keyLabel || item.keyId || item.candidateId}:${item.reason}`)
              .join(", ")
          } : {})
        });
    } else if (config.compact.upstream_mode === "split") {
      trace.add("credential", "compact_upstream", "压缩请求走独立压缩上游", {
        upstream_mode: "split",
        model_mode: config.compact.model_mode
      });
    }
    trace.add("protocol", plan.upstreamProtocol === "openai_responses" ? "passthrough" : "translate",
      `上游协议 ${plan.upstreamProtocol}`, {
        upstream_protocol: plan.upstreamProtocol,
        upstream_host: plan.upstream.host,
        source_model: transaction.sourceModel,
        target_model: transaction.targetModel,
        compaction_mode: classification.compactionMode,
        compact_bridge_replacements: plan.compactBridgeReplacements
      });

    const dedupeInput = {
      method: req.method ?? "POST",
      upstream: plan.upstream,
      authorization: transaction.requestHeaders.authorization ?? null,
      requestHeaders: transaction.requestHeaders,
      proxyUrl: plan.proxyUrl,
      body: transaction.upstreamBody
    };
    const canDedupeCompactResponse = classification.compactionMode === "remote_v1" &&
      plan.upstreamProtocol === "openai_responses";
    const cachedCompactResponse = canDedupeCompactResponse
      ? compactionBridge.getCachedCompactResponse(dedupeInput)
      : null;
    if (cachedCompactResponse) {
      applyCachedCompactResponse(transaction, cachedCompactResponse);
      trace.add("recovery", "compact_cache_hit", "命中压缩响应缓存", {
        upstream_host: plan.upstream.host,
        status: cachedCompactResponse.status
      });
      runtime.liveRequests.annotate(requestId, { phase: "settling" });
      compactResponseItemCount = cachedCompactResponse.compactResponseItemCount;
      if ((config.primary_failover.state_recovery_retention_hours ?? 0) > 0) {
        const observer = createOpenAiStreamObserver(cachedCompactResponse.responseHeaders);
        observer?.observe(cachedCompactResponse.responseBody);
        rememberProviderCheckpoint({ store: logger.providerStateRecovery, checkpointGeneration,
          conversationHash: providerStateConversationHash(primaryRouteRequestContextFromBody(transaction.rawBody, req.headers)),
          retentionHours: config.primary_failover.state_recovery_retention_hours ?? 0,
          requestBody: transaction.upstreamBody, mode: "remote_v1", result: {
            ...cachedCompactResponse, errorSummary: null, responseBodyTruncated: false,
            streamSummary: await observer?.finish() ?? null, clientDisconnectPhase: res.destroyed ? "before_terminal" : "none"
          } });
      }
      writeBufferedUpstreamResult(
        res,
        cachedCompactResponse,
        {
          "x-compactgate-route": route,
          ...compactionResponseHeaders(classification),
          ...requestProfileResponseHeaders(requestProfile),
          "x-compactgate-model": transaction.targetModel ?? "",
          "x-compactgate-request-id": requestId
        }
      );
      return;
    }
    invokedTransport = true;

    const extraResponseHeaders = {
      "x-compactgate-route": route,
      ...compactionResponseHeaders(classification),
      ...requestProfileResponseHeaders(requestProfile),
      "x-compactgate-model": transaction.targetModel ?? "",
      "x-compactgate-request-id": requestId,
      ...(plan.recoveredContextFidelity ? {
        "x-compactgate-state-recovery": "recovered", "x-compactgate-context-fidelity": plan.recoveredContextFidelity
      } : {})
    };
    const targetStateDomain = selectedConfig.compact.upstream_mode === "primary"
      ? stateDomainForPrimary(selectedConfig.primary, primarySelection?.profileId ?? requestProfile?.profileId, primarySelection?.keyId,
          { headers: upstreamResourceHeaderIdentity(transaction.requestHeaders, plan.sensitiveHeaderNames, Boolean(oauthProvider)), upstream })
      : upstream.origin;
    const stateAnalysis = analyzeProviderState(transaction.upstreamBody);
    const recoveryEnabled = config.primary_failover.state_portability === "recover_on_error" && plan.upstreamProtocol === "openai_responses";
    let statusRetriesRemaining = 3;

    // 方案 B:流式转发原始上游 SSE 流给客户端。Codex compact 用 collect_compaction_output 逐事件消费,
    // 需要 response.created / response.output_item.done / response.completed 事件;缓冲后转 JSON 会让客户端
    // 长时间收不到任何字节而断开(Client disconnected before upstream response completed)。
    // 完整响应同时缓冲在 transaction.responseBody,供归一化、桥接存储与 dedupe 重放使用。
    let compactUpstreamAttempts = 0;
    const sendCompact: typeof sendOpenAiUpstreamRequest = options => {
      let attempts = 0;
      return sendOpenAiUpstreamRequest({
        ...options,
        onAttemptStarted: () => {
          compactUpstreamAttempts += 1;
          trace.add("upstream", "attempt_started", `第 ${compactUpstreamAttempts} 次请求上游 ${upstream.host}`, {
            attempt: compactUpstreamAttempts, upstream_host: upstream.host
          });
          runtime.liveRequests.annotate(requestId, { phase: "upstream", attempt: compactUpstreamAttempts });
          if (attempts++ > 0) statusRetriesRemaining--;
          if (!attemptedUpstream && selectedConfig.compact.upstream_mode === "primary") {
            studioEvents.broadcastKeyActivity("codex", primarySelection?.profileId ?? requestProfile?.profileId ?? null,
              primarySelection?.keyId ?? enabledApiKeyPool(selectedConfig.primary)[0]?.id ?? null, configRevision);
          }
          attemptedUpstream = true;
        },
        maxBufferedResponseBytes: classification.compactionMode === "remote_v1" ? MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES : undefined,
        requireCompleteResponse: classification.compactionMode === "remote_v1",
        requireCompleteJsonResponse: true,
        maxObservedStreamEventBytes: DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES,
        retryHttpStatuses: [502, 503, 504],
        maxHttpStatusRetries: statusRetriesRemaining,
        streamProtocol: plan.upstreamProtocol === "anthropic_messages" ? "anthropic" : "openai",
        responseTransform: pickResponseTransform(
          plan,
          classification.compactionMode === "remote_v1",
          transaction,
          oauthProvider
        )
      });
    };
    const sendOptions = { req, res, upstream, startedAt, timeoutMs: plan.timeoutMs, timeoutMessage: plan.timeoutMessage,
      requestHeaders: transaction.requestHeaders, proxyUrl: plan.proxyUrl, extraResponseHeaders };
    const recovery = recoveryEnabled && stateAnalysis.hasProviderOwnedState
      ? await sendRecoveringResponsesRequest({ ...sendOptions, send: sendCompact,
          canonicalBody: transaction.upstreamBody, targetStateDomain,
          recoverCompaction: conversationHash ? body => restoreProviderCheckpoint(logger.providerStateRecovery,
            conversationHash, body, config.primary_failover.state_recovery_retention_hours ?? 0) : undefined,
          startGenericRecovery: () => null
        }) : null;
    if (recovery) {
      transaction.requestHeaders = requestHeadersForCompiledBody(transaction.requestHeaders, transaction.upstreamBody, recovery.body, false);
      transaction.upstreamBody = recovery.body;
    }
    const result = recovery?.result ?? await sendCompact({ ...sendOptions, body: transaction.upstreamBody });
    providerStatePortability = buildProviderStatePortabilityLog({ enabled: recoveryEnabled, conversationHash,
      sourceProfileId: null, targetProfileId: primarySelection?.profileId ?? requestProfile?.profileId ?? null,
      sourceStateDomain: null, targetStateDomain, targetStateFreeSuccess: false, analysis: stateAnalysis, recovery });

    applyOpenAiProxyUpstreamResult(transaction, result);
    applyClientResult(transaction, result, plan);
    for (const attempt of recovery?.attempts ?? []) {
      trace.add("recovery", "recovery_attempt", `状态恢复：${attempt.strategy}`, {
        strategy: attempt.strategy,
        status: attempt.status,
        error_code: attempt.errorCode,
        fidelity: attempt.compiled.fidelity
      });
    }
    trace.add("upstream", "upstream_result",
      `上游 ${result.status}${result.errorSummary ? `：${traceErrorSummary(result.errorSummary)}` : ""}`, {
        status: result.status,
        stream_outcome: transaction.streamOutcome,
        first_token_ms: result.firstTokenMs,
        error: traceErrorSummary(result.errorSummary)
      });
    runtime.liveRequests.annotate(requestId, { phase: "settling" });
    if (canDedupeCompactResponse && transaction.streamOutcome === "success" && !result.streamSummary &&
      parseResponseJson(result.responseBody, result.responseHeaders)?.status === "cancelled") {
      transaction.streamOutcome = "upstream_stream_incomplete";
      transaction.errorSummary = "Upstream compact response ended with cancelled.";
    }
    if (transaction.streamOutcome === "success" && !transaction.errorSummary) {
      rememberProviderCheckpoint({ store: logger.providerStateRecovery, checkpointGeneration,
        conversationHash: providerStateConversationHash(primaryRouteRequestContextFromBody(transaction.rawBody, req.headers)),
        retentionHours: config.primary_failover.state_recovery_retention_hours ?? 0,
        requestBody: plan.responsesRequestBody ?? transaction.upstreamBody, clientRequestBody: transaction.rawBody,
        requestFidelity: recovery?.attempts.at(-1)?.compiled.fidelity ?? plan.recoveredContextFidelity, result,
        mode: classification.compactionMode === "remote_v1" ? "remote_v1" : "remote_v2", upstreamProtocol: plan.upstreamProtocol });
    }
    const clientResponseBody = result.clientResponseBody ?? transaction.responseBody;
    const clientResponseHeaders = result.clientResponseHeaders ?? transaction.responseHeaders;
    // 远程压缩归一化仅用于桥接存储和诊断日志,不写回客户端。本地摘要压缩返回普通
    // Responses 流,不能把它误记为缺失 compaction output。
    const unnormalizedResponse = {
      normalized: false,
      reason: null,
      syntheticSource: null,
      bridgeOutput: clientResponseBody,
      responseItemCount: undefined
    };
    const normalizedResponse = classification.compactionMode === "remote_v1" &&
      plan.upstreamProtocol === "openai_responses"
      ? normalizeCompactResponse({
          status: transaction.status,
          responseBody: transaction.responseBody,
          responseHeaders: transaction.responseHeaders,
          requestBody: transaction.upstreamBody
        })
      : unnormalizedResponse;
    transaction.compactResponseNormalized = normalizedResponse.normalized;
    transaction.compactResponseNormalizeReason = normalizedResponse.reason;
    transaction.compactResponseSyntheticSource = normalizedResponse.syntheticSource;
    if (!result.clientResponseHeaders) compactResponseItemCount = normalizedResponse.responseItemCount;
    transaction.requestType = responseTransport(clientResponseHeaders) ?? transaction.requestType;
    if (
      transaction.status >= 200 &&
      transaction.status < 300 &&
      transaction.streamOutcome === "success" &&
      !transaction.errorSummary &&
      plan.compactBridgeScope
    ) {
      if (classification.compactionMode === "remote_v1") {
        compactionBridge.storeCompactResponse(normalizedResponse.bridgeOutput, {
          scope: plan.compactBridgeScope,
          // Normalizing an SSE envelope does not make its native compaction synthetic.
          source: normalizedResponse.normalized && normalizedResponse.responseItemCount === 0 ? "synthetic" : "standard"
        });
        // The wire cache cannot replay a response whose client protocol was transformed.
        if (canDedupeCompactResponse && !result.clientResponseHeaders && !recovery?.trigger) {
          compactionBridge.storeCompactDedupeResponse(dedupeInput, {
            status: transaction.status,
            responseBody: transaction.responseBody,
            responseHeaders: transaction.responseHeaders,
            compactResponseNormalized: transaction.compactResponseNormalized,
            compactResponseNormalizeReason: transaction.compactResponseNormalizeReason,
            compactResponseSyntheticSource: transaction.compactResponseSyntheticSource,
            compactResponseItemCount: normalizedResponse.responseItemCount,
            firstTokenMs: transaction.firstTokenMs
          });
        }
      }
    }
  } catch (error) {
    if (error instanceof UpstreamRequestError) {
      applyUpstreamFailureToTransaction(transaction, error.details);
    }
    transaction.status = error instanceof ConfigError ? error.status ?? 400 : error instanceof ProtocolConversionError
      ? error.status
      : error instanceof RequestBodyTooLargeError
        ? 413
        : invokedTransport || error instanceof UpstreamRequestError
          ? 502
          : 400;
    transaction.errorSummary = summaryForError(error);

    if (!transaction.sourceModel && transaction.rawBody.byteLength > 0) {
      const parsedBody = parseJsonRecord(transaction.rawBody);
      transaction.sourceModel = typeof parsedBody?.model === "string" ? parsedBody.model : null;
    }

    if (!res.headersSent) {
      if (error instanceof AdmissionError) {
        res.setHeader("retry-after", error.code === "admission_closed" ? "5" : "1");
      } else if (error instanceof KeyRateLimitError) {
        res.setHeader("retry-after", String(error.retryAfterSeconds));
      }
      sendTransactionJson(transaction, res, {
        error: error instanceof AdmissionError
          ? { type: error.type, code: error.code, message: transaction.errorSummary }
          : error instanceof KeyRateLimitError
          ? { type: error.type, code: error.code, message: transaction.errorSummary }
          : error instanceof ModelAccessDeniedError
          ? { type: "invalid_request_error", code: error.code, message: transaction.errorSummary }
          : transaction.errorSummary,
        request_id: requestId
      });
    } else {
      res.destroy(error instanceof Error ? error : new Error(transaction.errorSummary));
    }
  } finally {
    if (primarySelection && !requestProfile) {
      primaryFailover.recordResult(primarySelection, attemptedUpstream ? {
        status: transaction.status,
        accountFailure: transaction.accountFailure,
        errorSummary: transaction.errorSummary,
        streamOutcome: transaction.streamOutcome,
        responseBody: transaction.responseBody,
        responseHeaders: transaction.responseHeaders,
        firstTokenMs: transaction.firstTokenMs,
        usage: transaction.usage
      } : null);
    }
    recordTraceResult(trace, transaction, startedAt);
    await finalizeFromTransaction(transaction, {
      logger,
      captureWriter,
      studioEvents,
      codexVersionMonitor,
      route,
      compactionMode: classification.compactionMode,
      compactResponseItemCount,
      compactionDetectionSource: classification.detectionSource,
      req,
      url,
      startedAt,
      startedAtIso,
      upstream,
      requestId,
      providerStatePortability,
      decisionTrace: trace.finish(),
      persistBody: config.logging.persist_body,
      keyName: null,
      profileId: primarySelection?.profileId ?? requestProfile?.profileId ?? null,
      profileName: primarySelection?.profileName ?? requestProfile?.profileName ?? null
    });
  }
}
