/**
 * OpenAI primary request flow: planning, provider-state recovery, upstream send
 * and settlement. Extracted from `openai-proxy.ts`; behavior is unchanged.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendWithWebSearch, sumRoundUsage, webSearchConfigured, webSearchRequest } from "./web-search-fallback.js";
import { webSearchScopeHash } from "./web-search-capabilities.js";
import type { CompactGateConfig, ProviderStatePortabilityLog, RouteKind } from "../shared/types.js";
import { UnresolvedCompactionStateError } from "./compaction-bridge.js";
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
import { credentialCandidateId, DIRECT_API_KEY_ID, enabledApiKeyPool, upstreamResourceHeaderIdentity } from "./credentials.js";
import { codexPrimaryCandidates } from "./primary-failover-candidates.js";
import { prepareOAuthRequest } from "./oauth-transport.js";
import { waitForRequestPreparation } from "./request-preparation.js";
import { endpointFromPath, isRecord, RequestBodyTooLargeError, readRawBody, summaryForError } from "./http-utils.js";
import { responseFailureSummary } from "./usage-error.js";
import { parseJsonRecord as parseResponseJson } from "./usage-utils.js";
import { primaryRouteRequestContextFromBody, type PrimaryRouteSelection } from "./primary-failover.js";
import { normalizeRequestContext, responseResourceId } from "./primary-failover-context.js";
import { readResponseId } from "./primary-failover-result.js";
import { buildPrimaryOpenAiProxyPlan } from "./openai-proxy-plan.js";
import { applyOpenAiProxyUpstreamResult, applyUpstreamFailureToTransaction, createOpenAiProxyTransactionState, finalizeFromTransaction, sendTransactionJson } from "./openai-proxy-transaction.js";
import { classifyOpenAiRequest, hasRemoteV2CompactionState, type OpenAiRequestClassification } from "./routing.js";
import { type ServerRuntime } from "./server-runtime.js";
import { recordTraceResult, traceErrorSummary } from "./decision-trace.js";
import { extractRequestMetadata, responseTransport } from "./usage.js";
import type { TokenUsageMetrics } from "./usage.js";
import { classifyAnthropicUpstreamResult, classifyOpenAiUpstreamResult, sendOpenAiUpstreamRequest, UpstreamRequestError, writeBufferedUpstreamResult, type BufferedUpstreamResult } from "./upstream-client.js";
import { ProtocolConversionError, UnsupportedClientProtocolError } from "./protocol-conversion.js";
import { DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES } from "./upstream-response-buffer.js";
import { analyzeProviderState, hashProviderStateBody, lowerFidelity, ProviderStateRecoveryUnavailableError, type CompileProviderStateOptions, type ProviderStateFidelity } from "./provider-state-portability.js";
import { sendRecoveringResponsesRequest } from "./provider-state-request.js";
import { providerStateBindingIdentityHashes, providerStateConversationHash } from "./provider-state-binding.js";
import { isLegacyDefaultStateDomain, stateDomainForPrimary } from "./provider-state-domain.js";
import { isEligibleGenericProviderStateFailure, CONFIRMED_WINDOW_TTL_MS, PROVIDER_STATE_LEGACY_FAILURE_THRESHOLD, PROVIDER_STATE_LEGACY_FAILURE_TTL_MS, PROVIDER_STATE_TARGET_HEALTH_TTL_MS, providerStateLegacyFailureKey, providerStateTargetHealthKey, type ProviderStateTargetScope } from "./provider-state-evidence.js";
import { completedResponseOutput, confirmedWindowEvidenceKey, rememberProviderCheckpoint, restoreProviderCheckpoint, recoveryPlanKey } from "./provider-state-checkpoints.js";
import { recoveryHash } from "./provider-state-recovery-store.js";
import { proxyCompactRequest } from "./openai-proxy-compact.js";
import { buildProviderStatePortabilityLog, compactionResponseHeaders, applyClientResult, pickResponseTransform, requestProfileResponseHeaders, selectionReasonLabel, syncScheduledPrimaryProfile, type OpenAiRequestScope } from "./openai-proxy-shared.js";

export async function proxyPrimaryRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  config: CompactGateConfig,
  runtime: ServerRuntime,
  scope: OpenAiRequestScope
): Promise<void> {
  const { configStore, logger, captureWriter, compactionBridge, studioEvents, primaryFailover, codexVersionMonitor, clientIdentity } = runtime;
  const { requestId, startedAtIso, startedAt, checkpointGeneration, requestProfile, pendingSyncs, trace } = scope;
  let route: RouteKind = "primary";
  let classification: OpenAiRequestClassification = {
    route: "primary",
    compactionMode: null,
    detectionSource: null
  };
  let delegatedToCompact = false;
  let attemptedUpstream = false;
  const modelList = req.method === "GET" && endpointFromPath(url.pathname) === "/models";
  const trackPrimarySelection = !requestProfile && !modelList;
  let searchContext: Parameters<typeof sendWithWebSearch>[1] | null = null;
  let searchHealthResult: BufferedUpstreamResult | null = null;
  let searchUsage: TokenUsageMetrics | null = null;
  let searchRequestBody: Buffer | null = null;
  let upstreamAttempts = 0;
  const sendUpstream: typeof sendOpenAiUpstreamRequest = (options) => {
    const send: typeof sendOpenAiUpstreamRequest = attempt => sendOpenAiUpstreamRequest({ ...attempt, requireCompleteJsonResponse: true,
      rejectHtmlResponse: modelList ||
        attempt.req.method === "POST" && ["/responses", "/chat/completions"].includes(transaction.requestMetadata?.endpoint ?? ""),
      maxObservedStreamEventBytes: DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES, onAttemptStarted: () => {
      upstreamAttempts += 1;
      trace.add("upstream", "attempt_started", `第 ${upstreamAttempts} 次请求上游 ${upstream.host}`, {
        attempt: upstreamAttempts, upstream_host: upstream.host
      });
      runtime.liveRequests.annotate(requestId, { phase: "upstream", attempt: upstreamAttempts });
      if (!attemptedUpstream && !modelList) {
        studioEvents.broadcastKeyActivity("codex", primarySelection?.profileId ?? null,
          primarySelection?.keyId ?? enabledApiKeyPool(primarySelection?.config.primary ?? config.primary)[0]?.id ?? null,
          configRevision);
      }
      attemptedUpstream = true;
    } });
    return searchContext ? sendWithWebSearch(options, searchContext, send) : send(options);
  };
  let primarySelection: PrimaryRouteSelection | null = null;
  let upstream = new URL(config.primary.base_url);
  let configRevision = configStore.revision;
  let providerStatePortability: ProviderStatePortabilityLog | null = null;
  const transaction = createOpenAiProxyTransactionState();

  try {
    // /responses can only be classified as local compact after its body arrives.
    transaction.rawBody = await waitForRequestPreparation(signal => readRawBody(req, undefined, signal), {
      req, res, startedAt, timeoutMessage: "Primary request timed out while reading its body.",
      timeoutMs: req.method === "POST" && endpointFromPath(url.pathname) === "/responses"
        ? Math.max(config.timeouts.primary_ms, config.timeouts.compact_ms) : config.timeouts.primary_ms
    });
    // A slow body must not reconcile shared health back to an obsolete config.
    // Explicit profiles keep their isolated snapshot and never mutate that state.
    if (!requestProfile) {
      config = configStore.get();
      configRevision = configStore.revision;
    }
    transaction.requestMetadata = extractRequestMetadata(url.pathname, transaction.rawBody);
    transaction.requestType = transaction.requestMetadata.requestType;
    classification = classifyOpenAiRequest(url.pathname, transaction.rawBody, req.headers);
    if (classification.route === "compact" && classification.compactionMode !== "remote_v2") {
      delegatedToCompact = true;
      await proxyCompactRequest(req, res, url, config, runtime, scope, classification, {
        rawBody: transaction.rawBody,
        requestMetadata: transaction.requestMetadata
      });
      return;
    }

    trace.add("route", "route_classified",
      `路由 ${classification.route}${classification.compactionMode ? `（${classification.compactionMode}）` : ""}`,
      {
        route: classification.route,
        compaction_mode: classification.compactionMode,
        detection_source: classification.detectionSource,
        path: url.pathname,
        method: req.method ?? "GET"
      });
    runtime.liveRequests.annotate(requestId, { route: classification.route });
    const primaryRequestContext = primaryRouteRequestContextFromBody(
      transaction.rawBody,
      req.headers,
      transaction.requestMetadata.endpoint,
      "primary",
      req.method
    );
    const conversationIdentityHash = providerStateConversationHash(primaryRequestContext);
    const explicitPool = requestProfile ? enabledApiKeyPool(config.primary) : [];
    const explicitKey = explicitPool.length === 1 && explicitPool[0].id === DIRECT_API_KEY_ID ? undefined : explicitPool[0];
    const explicitSelection: PrimaryRouteSelection | null = requestProfile
      ? {
          config,
          profileId: requestProfile.profileId,
          keyId: explicitKey?.id ?? null,
          keyLabel: explicitKey?.label || null,
          candidateId: credentialCandidateId(requestProfile.profileId, explicitKey?.id ?? null),
          profileName: requestProfile.profileName,
          generation: 0,
          healthVersion: 0,
          healthFailures: 0,
          context: normalizeRequestContext(primaryRequestContext),
          reason: "explicit_profile"
        }
      : null;
    let candidates: ReturnType<typeof codexPrimaryCandidates> = [];
    let plan: ReturnType<typeof buildPrimaryOpenAiProxyPlan>;
    for (;;) {
      if (!requestProfile) {
        config = configStore.get();
        configRevision = configStore.revision;
        candidates = codexPrimaryCandidates(config);
      }
      const primarySelectionOverride = explicitSelection ??
        primaryFailover.preview(config, primaryRequestContext, candidates);
      plan = buildPrimaryOpenAiProxyPlan({
        config,
        url,
        headers: req.headers,
        rawBody: transaction.rawBody,
        endpoint: transaction.requestMetadata.endpoint,
        method: req.method,
        compactionBridge,
        primaryFailover,
        preserveRemoteV2State: hasRemoteV2CompactionState(url.pathname, transaction.rawBody, req.headers),
        primarySelectionOverride,
        reservePrimarySelection: false,
        synthesizeRemoteV2Compaction: classification.route === "compact" &&
          classification.compactionMode === "remote_v2",
        clientIdentity,
        restoreCompaction: conversationIdentityHash ? body => restoreProviderCheckpoint(
          logger.providerStateRecovery, conversationIdentityHash, body, config.primary_failover.state_recovery_retention_hours ?? 0
        ) : undefined
      });
      const selection = plan.primarySelection;
      if (!trackPrimarySelection || !selection) break;
      if (!selection.keyAdmission) {
        try {
          primaryFailover.reserveSelection(selection, config.primary_failover.auto_schedule);
        } catch (error) {
          if (error instanceof KeyRateLimitError) {
            traceRateLimitRejected(trace, { id: selection.keyId, label: selection.keyLabel }, error);
          }
          throw error;
        }
        break;
      }
      const admissionKey = { id: selection.keyId, label: selection.keyLabel, policy: selection.keyAdmission };
      traceAdmissionWaiting(trace, admissionKey);
      const admissionStarted = performance.now();
      let outcome: "acquired" | "stale";
      try {
        outcome = await waitForRequestPreparation(
          signal => primaryFailover.admitSelection(selection, config.primary_failover.auto_schedule, {
            signal,
            remainingMs: plan.timeoutMs - (performance.now() - startedAt)
          }),
          {
            req,
            res,
            startedAt,
            // The gate enforces the precise remaining budget; the outer timer is a safety net.
            timeoutMs: plan.timeoutMs + 1_000,
            timeoutMessage: "Primary request timed out while waiting for admission."
          }
        );
      } catch (error) {
        if (error instanceof AdmissionError) {
          traceAdmissionRejected(trace, admissionKey, error, Math.max(0, Math.round(performance.now() - admissionStarted)));
        } else if (error instanceof KeyRateLimitError) {
          traceRateLimitRejected(trace, { id: selection.keyId, label: selection.keyLabel }, error);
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
    const inMemorySourceCandidateId = requestProfile
      ? null
      : primaryFailover.boundProfileId(primaryRequestContext);
    route = classification.route;
    upstream = plan.upstream;
    primarySelection = plan.primarySelection;
    runtime.liveRequests.annotate(requestId, {
      profile_id: primarySelection?.profileId ?? requestProfile?.profileId ?? null,
      upstream_host: plan.upstream.host,
      phase: "preparing"
    });
    if (requestProfile) {
      trace.add("profile", "explicit_profile",
        `显式档案 ${requestProfile.profileName ?? requestProfile.profileId}`, {
          profile_id: requestProfile.profileId,
          profile_name: requestProfile.profileName,
          source: requestProfile.source,
          key_id: explicitKey?.id ?? null,
          key_label: explicitKey?.label ?? null
        });
    } else if (primarySelection?.profileId) {
      trace.add("profile", "profile_selected",
        `选择档案 ${primarySelection.profileName ?? primarySelection.profileId}：${selectionReasonLabel(primarySelection.reason)}`, {
          profile_id: primarySelection.profileId,
          profile_name: primarySelection.profileName,
          key_id: primarySelection.keyId,
          key_label: primarySelection.keyLabel,
          reason: primarySelection.reason ?? null,
          candidates: candidates.length,
          ...(primarySelection.skipped?.length ? {
            skipped: primarySelection.skipped
              .map((item) => `${item.keyLabel || item.keyId || item.candidateId}:${item.reason}`)
              .join(", ")
          } : {})
        });
    } else {
      trace.add("profile", "no_candidates", "没有可用的 Codex 主路由候选", {
        reason: primarySelection?.reason ?? null
      });
    }
    const oauthProvider = await prepareOAuthRequest(
      primarySelection?.config.primary ?? config.primary, configStore.oauth, plan, req.method,
      { req, res, startedAt, timeoutMs: plan.timeoutMs, timeoutMessage: plan.timeoutMessage }
    );
    if (res.destroyed) throw new ConfigError("Client disconnected during OAuth preparation.", 499);
    if (trackPrimarySelection) {
      await waitForRequestPreparation(() => {
        const sync = syncScheduledPrimaryProfile({ configRevision, runtime, primarySelection });
        pendingSyncs.push(sync);
        return sync;
      }, { req, res, startedAt, timeoutMs: plan.timeoutMs, timeoutMessage: plan.timeoutMessage });
    }
    transaction.sourceModel = plan.sourceModel;
    transaction.targetModel = plan.targetModel;
    transaction.upstreamBody = plan.upstreamBody;
    if (plan.upstreamProtocol === "openai_responses") {
      transaction.requestMetadata.reasoningEffort = extractRequestMetadata(
        url.pathname,
        transaction.upstreamBody
      ).reasoningEffort;
    }
    transaction.requestHeaders = plan.requestHeaders;
    transaction.sensitiveHeaderNames = plan.sensitiveHeaderNames;
    transaction.compactBridgeReplacements = plan.compactBridgeReplacements;
    trace.add("protocol", plan.translateResponses ? "translate" : "passthrough",
      plan.translateResponses ? `协议转换 → ${plan.upstreamProtocol}` : `直通 ${plan.upstreamProtocol}`, {
        upstream_protocol: plan.upstreamProtocol,
        upstream_host: plan.upstream.host,
        translation: plan.translateResponses ? "translate" : "passthrough",
        source_model: transaction.sourceModel,
        target_model: transaction.targetModel,
        compact_bridge_replacements: plan.compactBridgeReplacements,
        compaction_mode: classification.compactionMode
      });

    const extraResponseHeaders = {
      "x-compactgate-route": route,
      ...compactionResponseHeaders(classification),
      ...requestProfileResponseHeaders(requestProfile),
      "x-compactgate-request-id": requestId,
      ...(plan.recoveredContextFidelity ? {
        "x-compactgate-state-recovery": "recovered", "x-compactgate-context-fidelity": plan.recoveredContextFidelity
      } : {})
    };
    const bindingIdentityHashes = providerStateBindingIdentityHashes(primaryRequestContext);
    const persistedBinding = logger.findProviderStateBinding(bindingIdentityHashes);
    const inMemorySourceCandidate = !persistedBinding && inMemorySourceCandidateId
      ? candidates.find(candidate => candidate.id === inMemorySourceCandidateId)
      : undefined;
    const sourceProfileId = persistedBinding?.profileId ?? inMemorySourceCandidate?.profileId ?? null;
    const sourceStateDomain = persistedBinding?.stateDomainId ??
      (inMemorySourceCandidate ? stateDomainForPrimary(inMemorySourceCandidate.primary,
        inMemorySourceCandidate.profileId, inMemorySourceCandidate.keyId) : null);
    const headerIdentity = upstreamResourceHeaderIdentity(transaction.requestHeaders, plan.sensitiveHeaderNames, Boolean(oauthProvider));
    const targetStateDomain = primarySelection
      ? stateDomainForPrimary(
          primarySelection.config.primary,
          primarySelection.profileId,
          primarySelection.keyId,
          { headers: headerIdentity, upstream }
        )
      : stateDomainForPrimary(config.primary, null, null, { headers: headerIdentity, upstream });
    // Old/default in-memory hints do not prove the source's effective account.
    const sourceProfile = config.profile_scopes?.codex?.profiles?.find(profile => profile.id === sourceProfileId);
    const explicitSourceDomain = sourceProfile && "primary" in sourceProfile.config
      ? sourceProfile.config.primary?.state_domain_id?.trim() : undefined;
    const legacySourceDomain = sourceStateDomain != null && isLegacyDefaultStateDomain(sourceStateDomain) &&
      sourceStateDomain !== explicitSourceDomain;
    // Evidence and successful repairs must describe the same effective resource.
    // Version the resource so evidence that omitted credential aliases cannot authorize a repair.
    const resourceIdentity = ["upstream-resource-v2", upstream.toString(), transaction.targetModel ?? "", JSON.stringify(headerIdentity), plan.proxyUrl,
      (primarySelection?.config.primary ?? config.primary).oauth_account_id ?? ""];
    const searchRequest = classification.route === "primary" && plan.translateResponses
      ? webSearchRequest(transaction.rawBody, "openai_responses") : null;
    if (searchRequest && webSearchConfigured(config.web_search_fallback)) {
      searchContext = { request: searchRequest, config: config.web_search_fallback, protocol: plan.upstreamProtocol,
        scopeHash: webSearchScopeHash(["codex", primarySelection?.profileId ?? "", plan.upstreamProtocol, searchRequest.tool.type, ...resourceIdentity]),
        scope: { route: "codex", protocol: plan.upstreamProtocol, tool_type: searchRequest.tool.type,
          model: transaction.targetModel ?? null, host: upstream.host },
        capabilities: logger.webSearchCapabilities, codexOAuth: oauthProvider === "openai-codex",
        onRecovery: value => { transaction.webSearchRecovery = value; },
        onModelResult: value => { searchHealthResult = value; },
        onModelRequest: value => { searchRequestBody = value; searchHealthResult = null; },
        prepareModelRequest: async options => {
          const request = { upstream: options.upstream, upstreamBody: options.body, requestHeaders: options.requestHeaders };
          await prepareOAuthRequest(primarySelection?.config.primary ?? config.primary, configStore.oauth, request, req.method,
            { req, res, startedAt, timeoutMs: plan.timeoutMs, timeoutMessage: plan.timeoutMessage });
          options.body = request.upstreamBody;
          transaction.requestHeaders = request.requestHeaders;
        },
        onModelUsage: usage => { searchUsage = sumRoundUsage(searchUsage, usage); } };
    }
    const stateAnalysis = analyzeProviderState(transaction.upstreamBody);
    const targetScope: ProviderStateTargetScope = {
      targetStateDomain,
      model: transaction.targetModel,
      endpoint: transaction.requestMetadata.endpoint,
      resourceHash: recoveryHash(plan.upstreamProtocol, ...resourceIdentity)
    };
    const targetHealthKey = providerStateTargetHealthKey(targetScope);
    const targetStateFreeSuccess = logger.hasProviderStateRecoveryEvidence(targetHealthKey);
    const recoveryEnabled = plan.translateResponses && config.primary_failover.state_portability === "recover_on_error" &&
      plan.upstreamProtocol === "openai_responses";
    const retentionHours = config.primary_failover.state_recovery_retention_hours ?? 0;
    const recoveryStore = logger.providerStateRecovery;
    const attemptRecovery = recoveryEnabled && stateAnalysis.hasProviderOwnedState;
    const windowScope = () => recoveryHash(targetHealthKey, primarySelection?.profileId ?? "", primarySelection?.keyId ?? "");
    let windowKey: string | null | undefined;
    const getWindowKey = () => {
      if (windowKey === undefined) windowKey = req.method === "POST" && targetScope.endpoint === "/responses" &&
        stateAnalysis.compactionItemCount === 1 ? confirmedWindowEvidenceKey(windowScope(), plan.upstreamBody, req.headers) : null;
      return windowKey;
    };
    let recoveryKey: string | null = null;
    if (attemptRecovery && conversationIdentityHash) {
      recoveryKey = recoveryPlanKey(recoveryHash(
        conversationIdentityHash, targetStateDomain, ...resourceIdentity
      ), transaction.upstreamBody);
    }
    const recoverCompaction: CompileProviderStateOptions["recoverCompaction"] = conversationIdentityHash
      ? body => restoreProviderCheckpoint(recoveryStore, conversationIdentityHash, body, retentionHours) : undefined;
    const legacyEvidenceCounts = new Map<string, number>();
    const startGenericRecovery: Parameters<typeof sendRecoveringResponsesRequest>[0]["startGenericRecovery"] = (result, afterErrorSpecificRepair) => {
      if (!targetStateFreeSuccess || !isEligibleGenericProviderStateFailure(result, afterErrorSpecificRepair)) return null;
      if (sourceStateDomain === targetStateDomain) return null;
      if (sourceStateDomain && !legacySourceDomain) return "profile_switch_failure";
      if (!conversationIdentityHash) return null;
      const key = providerStateLegacyFailureKey(targetScope, conversationIdentityHash, result);
      // Multiple model rounds of one request provide only one failure observation for this key.
      const count = legacyEvidenceCounts.get(key) ?? logger.rememberProviderStateRecoveryEvidence(
        key, "legacy_failure", PROVIDER_STATE_LEGACY_FAILURE_TTL_MS);
      legacyEvidenceCounts.set(key, count);
      return count >= PROVIDER_STATE_LEGACY_FAILURE_THRESHOLD ? "legacy_failure_threshold" : null;
    };
    let searchRecoveryFidelity: ProviderStateFidelity = plan.recoveredContextFidelity ?? "exact";
    if (searchContext && recoveryEnabled) {
      searchContext.sendModelRound = async (options, send) => {
        if (!analyzeProviderState(options.body).hasProviderOwnedState) return { result: await send(options), body: options.body };
        const recovered = await sendRecoveringResponsesRequest({ ...options, send: attempt => send({ ...options, ...attempt }), canonicalBody: options.body,
          canonicalFidelity: searchRecoveryFidelity,
          targetStateDomain, recoverCompaction, extraResponseHeaders: options.extraResponseHeaders ?? {},
          proxyUrl: options.proxyUrl ?? "", writeResponse: false, visibleRetryMode: "turn",
          hasConfirmedWindow: () => {
            const key = getWindowKey();
            return key != null && key === confirmedWindowEvidenceKey(windowScope(), options.body, req.headers) &&
              logger.hasProviderStateRecoveryEvidence(key);
          },
          startGenericRecovery: attemptRecovery ? startGenericRecovery : () => null });
        if (recovered.trigger) {
          searchRecoveryFidelity = lowerFidelity(searchRecoveryFidelity, recovered.attempts.at(-1)?.compiled.fidelity ?? "exact");
          const headers = options.extraResponseHeaders ??= {};
          const previous = headers["x-compactgate-context-fidelity"];
          Object.assign(headers, { "x-compactgate-state-recovery": recovered.unavailable ? "unavailable" : "recovered",
            "x-compactgate-context-fidelity": lowerFidelity(previous === "degraded" || previous === "summary" ? previous : "exact",
              searchRecoveryFidelity) });
          providerStatePortability = buildProviderStatePortabilityLog({ enabled: true,
            conversationHash: conversationIdentityHash, sourceProfileId, targetProfileId: primarySelection?.profileId ?? null,
            sourceStateDomain, targetStateDomain, targetStateFreeSuccess, analysis: analyzeProviderState(options.body), recovery: recovered });
        }
        return recovered;
      };
    }
    const recovery = attemptRecovery
      ? await sendRecoveringResponsesRequest({
          send: sendUpstream,
          // Once MCP fallback starts, only its model round can retry the body containing the tool result.
          canReplay: () => !transaction.webSearchRecovery,
          visibleRetryMode: classification.compactionMode === "remote_v2" ? "remote_v2" : "turn",
          req,
          res,
          upstream,
          startedAt,
          timeoutMs: plan.timeoutMs,
          timeoutMessage: plan.timeoutMessage,
          requestHeaders: transaction.requestHeaders,
          proxyUrl: plan.proxyUrl,
          canonicalBody: transaction.upstreamBody,
          canonicalFidelity: plan.recoveredContextFidelity,
          extraResponseHeaders,
          targetStateDomain,
          recoverCompaction,
          cachedPolicy: recoveryKey ? recoveryStore.findPolicy(recoveryKey) : null,
          hasConfirmedWindow: () => {
            const key = getWindowKey();
            return key !== null && logger.hasProviderStateRecoveryEvidence(key);
          },
          responseTransform: pickResponseTransform(plan, false, transaction, oauthProvider),
          startGenericRecovery
        })
      : null;
    if (recovery) {
      if (recovery.body !== transaction.upstreamBody) {
        delete transaction.requestHeaders["content-encoding"];
      }
      if (recovery.attempts.some((attempt) => attempt.strategy === "cross_domain")) {
        delete transaction.requestHeaders["x-codex-beta-features"];
      }
      transaction.upstreamBody = recovery.body;
    }
    const result = recovery?.result ?? await sendUpstream({
      req,
      res,
      upstream,
      startedAt,
      timeoutMs: plan.timeoutMs,
      timeoutMessage: plan.timeoutMessage,
      requestHeaders: transaction.requestHeaders,
      proxyUrl: plan.proxyUrl,
      body: transaction.upstreamBody,
      extraResponseHeaders,
      retryEmptyStreamError: classification.route !== "compact" &&
        plan.translateResponses &&
        plan.upstreamProtocol === "openai_responses" &&
        transaction.requestType === "stream",
      retryHttpStatuses: classification.route === "compact" ? [502, 503, 504] : undefined,
      maxHttpStatusRetries: classification.route === "compact" ? 3 : 0,
      streamProtocol: plan.upstreamProtocol === "anthropic_messages" ? "anthropic" : "openai",
      responseTransform: pickResponseTransform(
        plan,
        classification.compactionMode === "remote_v2",
        transaction,
        oauthProvider
      )
    });

    applyOpenAiProxyUpstreamResult(transaction, result);
    applyClientResult(transaction, result, plan, transaction.requestMetadata.requestType === "stream");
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
    if (searchRequestBody) transaction.upstreamBody = searchRequestBody;
    const clientResponseHeaders = result.clientResponseHeaders ?? transaction.responseHeaders;
    transaction.requestType = responseTransport(clientResponseHeaders) ?? transaction.requestType;
    providerStatePortability ??= buildProviderStatePortabilityLog({
      enabled: recoveryEnabled,
      conversationHash: conversationIdentityHash,
      sourceProfileId,
      targetProfileId: primarySelection?.profileId ?? null,
      sourceStateDomain,
      targetStateDomain,
      targetStateFreeSuccess,
      analysis: stateAnalysis,
      recovery
    });

    const finalAttempt = recovery?.attempts.at(-1)?.compiled;
    const rejectedSeal = finalAttempt?.visibleHistorySeal;
    const wire = rejectedSeal && result.clientResponseHeaders ? { ...result, responseBody: result.clientResponseBody!,
      responseHeaders: result.clientResponseHeaders, streamSummary: result.clientStreamSummary ?? null,
      responseBodyTruncated: result.clientResponseBodyTruncated !== false } : result;
    const sourceOutput = rejectedSeal ? completedResponseOutput(result, oauthProvider === "openai-codex") : null;
    const clientOutput = wire === result ? sourceOutput : completedResponseOutput(wire);
    if (classification.compactionMode === "remote_v2" && rejectedSeal && result.status < 400 && !res.destroyed) {
      const hasCompactOutput = (output: unknown[] | null) => output?.some(item =>
        isRecord(item) && item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.trim().length > 0 &&
        hashProviderStateBody(Buffer.from(item.encrypted_content)) !== rejectedSeal);
      const explicitFailure = result.streamSummary?.sawFailedEvent || result.streamSummary?.sawIncompleteEvent ||
        (!result.streamSummary && result.errorSummary && responseFailureSummary(parseResponseJson(result.responseBody, result.responseHeaders)));
      if (!explicitFailure && (transaction.streamOutcome !== "success" || !hasCompactOutput(clientOutput) || !hasCompactOutput(sourceOutput))) {
        transaction.status = 502;
        transaction.streamOutcome = "upstream_stream_incomplete";
        transaction.errorSummary ??= "Remote V2 visible-history retry did not return a complete compaction item.";
        for (const [name, value] of Object.entries(extraResponseHeaders)) res.setHeader(name, value);
        sendTransactionJson(transaction, res, { error: { type: "upstream_compaction_missing", message: transaction.errorSummary }, request_id: requestId });
      } else {
        writeBufferedUpstreamResult(res, wire, { ...extraResponseHeaders, ...(!explicitFailure ? {
          "x-compactgate-state-recovery": "recovered", "x-compactgate-context-fidelity": finalAttempt.fidelity } : {}) });
      }
    }

    const completedSuccessfully =
      transaction.status >= 200 &&
      transaction.status < 300 &&
      transaction.streamOutcome === "success" &&
      transaction.errorSummary === null;
    if (completedSuccessfully && res.headersSent && (!res.destroyed || res.writableFinished) &&
      rejectedSeal && recovery?.trigger === "explicit_400" &&
      result.clientDisconnectPhase === "none" && sourceOutput?.length && clientOutput?.length) {
      const key = getWindowKey();
      if (key) logger.rememberProviderStateRecoveryEvidence(key, "confirmed_window", CONFIRMED_WINDOW_TTL_MS);
    }
    if (recoveryKey && recovery?.policy && recovery.trigger && completedSuccessfully) {
      recoveryStore.rememberPolicy(recoveryKey, recovery.policy, Math.round((performance.timeOrigin + startedAt) * 1_000));
    }
    if (completedSuccessfully && plan.translateResponses) {
      rememberProviderCheckpoint({ store: recoveryStore, checkpointGeneration, conversationHash: conversationIdentityHash, retentionHours,
        requestBody: plan.responsesRequestBody ?? transaction.upstreamBody,
        clientRequestBody: transaction.rawBody,
        requestFidelity: lowerFidelity(searchRecoveryFidelity, recovery?.attempts.at(-1)?.compiled.fidelity ?? "exact"),
        result, mode: "remote_v2", upstreamProtocol: plan.upstreamProtocol });
    }
    if (completedSuccessfully && !modelList && !stateAnalysis.hasProviderOwnedState) {
      logger.rememberProviderStateRecoveryEvidence(
        targetHealthKey,
        "target_health",
        PROVIDER_STATE_TARGET_HEALTH_TTL_MS
      );
    }
    if (
      primarySelection?.profileId &&
      completedSuccessfully && !modelList && primarySelection.context.method !== "DELETE"
    ) {
      const responseId = readResponseId({
        responseId: transaction.responseId,
        status: transaction.status,
        errorSummary: null,
        responseBody: transaction.responseBody,
        responseHeaders: transaction.responseHeaders
      });
      const committedIdentityHashes = providerStateBindingIdentityHashes(
        responseResourceId(primarySelection.context.endpoint, primarySelection.context.method)
          ? { ...primarySelection.context, sessionKey: null, compactionStateKey: null }
          : primarySelection.context,
        responseId
      );
      // Earlier requests may have advanced a shared identity while this request was in flight.
      const committedGeneration = Math.max(persistedBinding?.generation ?? 0,
        ...committedIdentityHashes.map(identity => logger.findProviderStateBinding([identity])?.generation ?? 0));
      logger.rememberProviderStateBinding(committedIdentityHashes, {
        stateDomainId: targetStateDomain,
        profileId: primarySelection.profileId,
        generation: committedGeneration + (recovery?.trigger ? 1 : 0)
      }, Date.now(), Math.round((performance.timeOrigin + startedAt) * 1_000));
    }
  } catch (error) {
    // Once the compact path has taken the request it owns the response and its own
    // logging, so a throw arriving from inside it must not be answered again here:
    // writing a second body onto that stream corrupts what the client already
    // received. Rethrowing keeps the failure visible to the server's own handler.
    if (delegatedToCompact) {
      throw error;
    }
    if (error instanceof UpstreamRequestError) {
      applyUpstreamFailureToTransaction(transaction, error.details);
    }
    transaction.status = error instanceof ProviderStateRecoveryUnavailableError ? error.status : error instanceof ConfigError ? error.status ?? 400 : error instanceof ProtocolConversionError
      ? error.status
      : error instanceof RequestBodyTooLargeError
      ? 413
      : error instanceof UnresolvedCompactionStateError
        ? 422
        : 502;
    transaction.errorSummary = summaryForError(error);
    if (!res.headersSent) {
      if (error instanceof AdmissionError) {
        res.setHeader("retry-after", error.code === "admission_closed" ? "5" : "1");
      } else if (error instanceof KeyRateLimitError) {
        res.setHeader("retry-after", String(error.retryAfterSeconds));
      }
      sendTransactionJson(transaction, res, {
        error: error instanceof ProviderStateRecoveryUnavailableError
          ? { type: "invalid_request_error", code: error.code, message: transaction.errorSummary }
          : error instanceof AdmissionError
          ? { type: error.type, code: error.code, message: transaction.errorSummary }
          : error instanceof KeyRateLimitError
          ? { type: error.type, code: error.code, message: transaction.errorSummary }
          : error instanceof ModelAccessDeniedError
          ? { type: "invalid_request_error", code: error.code, message: transaction.errorSummary }
          : error instanceof UnsupportedClientProtocolError
          ? { type: "invalid_request_error", code: "unsupported_protocol", message: transaction.errorSummary }
          : transaction.errorSummary,
        request_id: requestId
      });
    } else {
      res.destroy(error instanceof Error ? error : new Error(transaction.errorSummary));
    }
  } finally {
    // Guarded rather than returned from: a `return` inside `finally` discards any
    // exception still propagating out of the try or the catch, so the delegation
    // check used to swallow whatever the compact path had thrown.
    if (!delegatedToCompact) {
    if (searchUsage) transaction.usage = searchUsage;
    if (primarySelection && trackPrimarySelection) {
      if (searchHealthResult && transaction.webSearchRecovery?.outcome === "failed") {
        const health = searchHealthResult as BufferedUpstreamResult;
        primaryFailover.recordResult(primarySelection, { status: health.status, errorSummary: health.errorSummary,
          accountFailure: health.streamSummary?.accountFailure,
          streamOutcome: searchContext?.protocol === "anthropic_messages" ? classifyAnthropicUpstreamResult(health) : classifyOpenAiUpstreamResult(health),
          responseBody: health.responseBody, responseHeaders: health.responseHeaders, firstTokenMs: health.firstTokenMs });
      } else {
      primaryFailover.recordResult(primarySelection, attemptedUpstream ? {
        responseId: transaction.responseId,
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
    }

      recordTraceResult(trace, transaction, startedAt);
      await finalizeFromTransaction(transaction, {
        logger,
        captureWriter,
        studioEvents,
        codexVersionMonitor,
        route,
        compactionMode: classification.compactionMode,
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
        keyName: primarySelection?.keyLabel ?? primarySelection?.profileName ?? null,
        profileId: primarySelection?.profileId ?? requestProfile?.profileId ?? null,
        profileName: primarySelection?.profileName ?? requestProfile?.profileName ?? null
      });
    }
  }
}
