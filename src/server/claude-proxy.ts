import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { profileIdHeader } from "./profile-id-header.js";
import type { RouteKind } from "../shared/types.js";
import { ConfigError } from "./config.js";
import { AdmissionError } from "./admission-queue.js";
import { KeyRateLimitError } from "./rate-limit.js";
import { traceRateLimitRejected } from "./rate-limit-trace.js";
import {
  traceAdmissionAdmitted,
  traceAdmissionRejected,
  traceAdmissionStale,
  traceAdmissionWaiting
} from "./admission-trace.js";
import { ModelAccessDeniedError } from "./model-access.js";
import { prepareOAuthRequest } from "./oauth-transport.js";
import { waitForRequestPreparation } from "./request-preparation.js";
import { createCodexResponseTransform } from "./oauth-response.js";
import { MAX_CLAUDE_LONG_CONTEXT_BYTES } from "./config-internals.js";
import {
  buildAnthropicUpstreamHeaders,
  buildClaudeUpstreamUrl,
  hostNeedsToolReferenceStripping,
  resolveClaudeCredential,
  resolveClaudeMappedModel,
  resolveClaudeRequestRouting,
  rewriteClaudeModelBody,
  stripClaudeToolReferenceBlocks
} from "./claude-models.js";
import type { ServerRuntime } from "./server-runtime.js";
import { DecisionTraceCollector, recordTraceResult, traceErrorSummary } from "./decision-trace.js";
import type { ClaudeKeySelection, ClaudeKeySelectionReason } from "./claude-key-pool.js";
import {
  applyClientIdentityUserAgent,
  isNativeClaudeUserAgent,
  isNativeCliRequest
} from "./client-identity.js";
import { DIRECT_API_KEY_ID, enabledApiKeyPool, upstreamResourceHeaderIdentity } from "./credentials.js";
import { applyHostQuirks, resolveHostShortCircuit } from "./host-quirks.js";
import {
  buildUpstreamHeaders,
  copyResponseHeaders,
  RequestBodyTooLargeError,
  readHeaderString,
  readRawBody,
  summaryForError
} from "./http-utils.js";
import {
  applyOpenAiProxyUpstreamResult,
  applyUpstreamFailureToTransaction,
  createOpenAiProxyTransactionState,
  extractProxyUsage,
  extractUpstreamAccountFailure,
  finalizeFromTransaction,
  sendTransactionJson
} from "./openai-proxy-transaction.js";
import {
  extractRequestMetadata,
  extractSourceModel,
  responseTransport
} from "./usage.js";
import type { TokenUsageMetrics } from "./usage.js";
import {
  classifyOpenAiUpstreamResult,
  classifyAnthropicUpstreamResult,
  sendBufferedUpstreamRequest,
  summarizeOpenAiStreamFailure,
  summarizeAnthropicStreamFailure,
  UpstreamRequestError
} from "./upstream-client.js";
import type { BufferedUpstreamResult } from "./upstream-client.js";
import {
  anthropicRequestToChat,
  anthropicRequestToResponses,
  ProtocolConversionError,
  UnsupportedClientProtocolError
} from "./protocol-conversion.js";
import {
  createAnthropicPassthroughResponseTransform,
  createChatToAnthropicResponseTransform,
  createOpenAiInputTokensToAnthropicResponseTransform,
  createResponsesToAnthropicResponseTransform
} from "./protocol-stream.js";
import { assertAnthropicClientEndpoint, buildUpstreamUrl, isProtocolConversionRequest, upstreamPathForEndpoint } from "./routing.js";
import { DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES } from "./upstream-response-buffer.js";
import { prepareCrossProtocolSearch, sendWithWebSearch, sumRoundUsage, webSearchConfigured, webSearchRequest } from "./web-search-fallback.js";
import { webSearchScopeHash } from "./web-search-capabilities.js";
import { analyzeProviderState, lowerFidelity, type ProviderStateFidelity } from "./provider-state-portability.js";
import { sendRecoveringResponsesRequest } from "./provider-state-request.js";

export const ANTHROPIC_PROXY_PREFIX = "/anthropic";

export async function proxyClaudeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  runtime: ServerRuntime
): Promise<void> {
  const { configStore, logger, captureWriter, studioEvents, claudeKeyPool, clientIdentity, liveRequests } = runtime;
  const startedAtIso = new Date().toISOString();
  const startedAt = performance.now();
  const trace = new DecisionTraceCollector(startedAt);
  // Only a real Claude Code request feeds the extracted UA. Recording anything
  // else would make the proxy impersonate whatever last called it — and once
  // rewriting is on, re-record its own synthesized value.
  const inboundUserAgent = readHeaderString(req.headers["user-agent"]);
  if (clientIdentity && isNativeClaudeUserAgent(inboundUserAgent)) {
    clientIdentity.observeCliUserAgent("claude", inboundUserAgent);
  }
  let config = configStore.get();
  const route: RouteKind = "claude";
  const requestId = randomUUID();
  const strippedUpstreamPath = url.pathname.slice(ANTHROPIC_PROXY_PREFIX.length);
  const upstreamPath = strippedUpstreamPath || "/";
  const modelList = req.method === "GET" && (upstreamPath === "/models" || upstreamPath === "/v1/models");
  const messagesRequest = isProtocolConversionRequest(req.method, upstreamPath, "anthropic");
  let upstream = buildClaudeUpstreamUrl(config.claude.primary.base_url, upstreamPath, url.search);
  let routing: ReturnType<typeof resolveClaudeRequestRouting> | null = null;
  const transaction = createOpenAiProxyTransactionState();
  let claudeKeySelection: ClaudeKeySelection | null = null;
  let upstreamAttempted = false;
  let searchHealthResult: BufferedUpstreamResult | null = null;
  let searchUsage: TokenUsageMetrics | null = null;
  let searchRecoveryFidelity: ProviderStateFidelity = "exact";
  // Resolved after the key selection below; must live at function scope so the
  // finalizer in `finally` can read it.
  let keyName: string | null = null;
  liveRequests.begin({
    request_id: requestId,
    method: req.method ?? "GET",
    path: url.pathname,
    started_at: startedAtIso
  });

  try {
    // Claude retains an explicit body cap independently of the shared reader's uncapped default.
    transaction.rawBody = await waitForRequestPreparation(signal => readRawBody(req, MAX_CLAUDE_LONG_CONTEXT_BYTES, signal), {
      req, res, startedAt, timeoutMs: config.timeouts.claude_ms, timeoutMessage: "Claude request timed out while reading its body."
    });
    // Select and reserve from one current generation, never the pre-body
    // snapshot that may now contain replaced credentials.
    const baseConfig = configStore.get();
    let configRevision = configStore.revision;
    transaction.requestMetadata = extractRequestMetadata(upstreamPath, transaction.rawBody);
    transaction.requestType = transaction.requestMetadata.requestType;
    assertAnthropicClientEndpoint(transaction.requestMetadata.endpoint);
    transaction.sourceModel = extractSourceModel(transaction.rawBody);
    let mappedClaudeModel: string | null = null;
    if (claudeKeyPool) {
      for (;;) {
        const currentConfig = configStore.get();
        configRevision = configStore.revision;
        const currentRouting = resolveClaudeRequestRouting(
          currentConfig,
          transaction.rawBody,
          transaction.sourceModel,
          req.headers,
          req.socket.remoteAddress
        );
        routing = currentRouting;
        config = currentRouting.config;
        mappedClaudeModel = currentRouting.sceneModel ??
          resolveClaudeMappedModel(transaction.sourceModel, currentRouting.config, transaction.rawBody) ??
          transaction.sourceModel;
        const outcome = await waitForRequestPreparation(
          signal => claudeKeyPool.selectAdmitted(
            config,
            currentRouting.profileId,
            req.headers,
            modelList ? null : mappedClaudeModel,
            {
              signal,
              remainingMs: config.timeouts.claude_ms - (performance.now() - startedAt),
              onAdmissionEvent: (event) => {
                if (event.type === "rate_limited") {
                  traceRateLimitRejected(trace, { id: event.keyId, label: event.keyLabel }, event.error);
                  return;
                }
                const admissionKey = { id: event.keyId, label: event.keyLabel, policy: event.policy };
                if (event.type === "waiting") traceAdmissionWaiting(trace, admissionKey);
                else if (event.type === "admitted") traceAdmissionAdmitted(trace, admissionKey, event.waitMs);
                else if (event.type === "stale") traceAdmissionStale(trace, admissionKey, event.waitMs);
                else traceAdmissionRejected(trace, admissionKey, event.error, event.waitMs);
              }
            }
          ),
          {
            req,
            res,
            startedAt,
            // The gate enforces the precise remaining budget; the outer timer is a safety net.
            timeoutMs: config.timeouts.claude_ms + 1_000,
            timeoutMessage: "Claude request timed out while waiting for admission."
          }
        );
        if (outcome.status === "stale") continue;
        claudeKeySelection = outcome.selection;
        break;
      }
    } else {
      routing = resolveClaudeRequestRouting(
        baseConfig,
        transaction.rawBody,
        transaction.sourceModel,
        req.headers,
        req.socket.remoteAddress
      );
      config = routing.config;
      mappedClaudeModel = routing.sceneModel ??
        resolveClaudeMappedModel(transaction.sourceModel, routing.config, transaction.rawBody) ??
        transaction.sourceModel;
    }
    trace.add("route", "route_classified",
      `Claude 场景 ${routing.scene}${routing.profileId ? ` → 档案 ${routing.profileName ?? routing.profileId}` : ""}`, {
        route: "claude",
        scene: routing.scene,
        profile_id: routing.profileId,
        profile_name: routing.profileName,
        profile_source: routing.profileSource,
        path: url.pathname,
        method: req.method ?? "GET"
      });
    liveRequests.annotate(requestId, { route: "claude", profile_id: routing.profileId, phase: "preparing" });
    if (claudeKeySelection) {
      config = {
        ...config,
        claude: {
          ...config.claude,
          primary: {
            ...config.claude.primary,
            api_key: claudeKeySelection.apiKey,
            // Emptied alongside, or the selection is inert: `resolveRouteCredential`
            // reads the pool before falling back, so a request that rotated onto the
            // second key still went out on the first — and the pool's health then
            // recorded that verdict against the key it never sent. This copy is
            // per-request and in memory only; an empty pool in the *file* means
            // "cleared", which is why the array is never emptied there.
            api_keys: []
          }
        }
      };
    }

    // The log shows which key carried the request, by the only stable handle —
    // its name. The route's own `api_key` is the profile's name; a pooled entry
    // shows its label. Read from `routing.config` (not the mutated `config`):
    // the injection above empties `api_keys` in the copy that resolved the
    // credential, while the label lookup still needs the pool.
    if (routing.profileId || claudeKeySelection) {
      if (claudeKeySelection && claudeKeySelection.keyId !== DIRECT_API_KEY_ID) {
        keyName = (routing.config.claude.primary.api_keys ?? [])
          .find((candidate) => candidate.id === claudeKeySelection?.keyId)
          ?.label ?? null;
      } else {
        // No pool — or the pool's own key — means the profile's key carried it.
        keyName = routing.profileName ?? routing.profileId;
      }
    }
    if (claudeKeySelection) {
      trace.add("credential", "key_selected",
        `选择密钥 ${keyName ?? claudeKeySelection.keyId}：${claudeKeyReasonLabel(claudeKeySelection.reason)}`, {
          key_id: claudeKeySelection.keyId,
          key_label: keyName,
          reason: claudeKeySelection.reason ?? null,
          ...(claudeKeySelection.skipped?.length ? {
            skipped: claudeKeySelection.skipped
              .map((item) => `${item.keyLabel}:${item.reason}`)
              .join(", ")
          } : {})
        });
    } else {
      trace.add("credential", "direct_credential", "使用档案直连凭据", {
        rotation_opt_out: config.claude.primary.rotation_opt_out === true
      });
    }
    transaction.targetModel = claudeKeySelection?.modelOverride ?? mappedClaudeModel;
    const upstreamProtocol = config.claude.primary.upstream_protocol;
    const normalizedUpstreamPath = upstreamPathForEndpoint(req.method ?? "POST", upstreamPath, "anthropic", upstreamProtocol);
    const countTokens = upstreamPath === "/v1/messages/count_tokens" || upstreamPath === "/messages/count_tokens";
    const openAiUpstream = upstreamProtocol === "openai_responses" || upstreamProtocol === "openai_chat";
    upstream = openAiUpstream
      ? buildUpstreamUrl(config.claude.primary.base_url, normalizedUpstreamPath, url.search)
      : buildClaudeUpstreamUrl(config.claude.primary.base_url, normalizedUpstreamPath, url.search);
    liveRequests.annotate(requestId, { upstream_host: upstream.host });
    transaction.upstreamBody = rewriteClaudeModelBody(
      transaction.rawBody,
      transaction.targetModel ?? "",
      messagesRequest && !openAiUpstream && !countTokens ? upstream : undefined
    );
    if (transaction.upstreamBody === transaction.rawBody) {
      // No mapping was applied (unreadable body or unchanged model); log the
      // model the upstream actually receives, not an intended override.
      transaction.targetModel = transaction.sourceModel;
    }
    // Routing has resolved the actual profile, but the body is still Messages.
    // Strip before conversion: the OpenAI converters reject tool_reference.
    if (hostNeedsToolReferenceStripping(new URL(config.claude.primary.base_url).hostname)) {
      transaction.upstreamBody = stripClaudeToolReferenceBlocks(transaction.upstreamBody);
    }
    if (openAiUpstream) {
      if (messagesRequest) {
        if (!countTokens) transaction.upstreamBody = prepareCrossProtocolSearch(
          transaction.upstreamBody, "anthropic_messages", upstreamProtocol, config.web_search_fallback
        );
        transaction.upstreamBody = upstreamProtocol === "openai_chat"
          ? anthropicRequestToChat(transaction.upstreamBody, { countTokens })
          : anthropicRequestToResponses(transaction.upstreamBody, { countTokens });
      }
      const auth = resolveClaudeCredential(config);
      transaction.requestHeaders = buildOpenAiRequestHeaders(
        req.headers,
        auth.apiKey,
        config.claude.primary.extra_headers
      );
    } else {
      const auth = resolveClaudeCredential(config);
      transaction.requestHeaders = buildAnthropicUpstreamHeaders(
        req.headers,
        auth.apiKey,
        config.claude.primary.extra_headers
      );
    }
    // The outbound protocol decides which CLI to impersonate, not the ingress
    // path: a Messages request routed to an OpenAI-protocol upstream leaves here
    // as Responses or Chat and must introduce itself as Codex. Runs after the
    // protocol-specific header cleanup above and before host quirks, so neither
    // undoes it.
    if (clientIdentity) {
      const identityKind = openAiUpstream ? "codex" : "claude";
      if (!isNativeCliRequest(identityKind, req.headers)) {
        applyClientIdentityUserAgent(
          transaction.requestHeaders,
          clientIdentity.userAgentFor(identityKind),
          Object.keys(config.claude.primary.extra_headers)
        );
      }
    }
    applyHostQuirks({
      host: upstream.hostname,
      sourceModel: transaction.sourceModel,
      targetModel: transaction.targetModel,
      headers: transaction.requestHeaders
    });
    transaction.sensitiveHeaderNames = Object.keys(config.claude.primary.extra_headers);
    if (transaction.upstreamBody !== transaction.rawBody) {
      delete transaction.requestHeaders["content-encoding"];
    }
    trace.add("protocol", openAiUpstream ? "translate" : "passthrough",
      openAiUpstream ? `协议转换 → ${upstreamProtocol}` : `直通 ${upstreamProtocol}`, {
        upstream_protocol: upstreamProtocol,
        upstream_host: upstream.host,
        translation: openAiUpstream ? "translate" : "passthrough",
        source_model: transaction.sourceModel,
        target_model: transaction.targetModel,
        upstream_path: normalizedUpstreamPath
      });

    const routeHeaders = {
      "x-compactgate-route": route,
      "x-compactgate-claude-route": "primary",
      "x-compactgate-claude-scene": routing.scene,
      ...(routing.profileId
        ? {
            ...Object.fromEntries([profileIdHeader(routing.profileId)]),
            "x-compactgate-profile-source": routing.profileSource
          }
        : {}),
      "x-compactgate-request-id": requestId
    };

    const shortCircuit = resolveHostShortCircuit({
      host: upstream.hostname,
      upstreamPath,
      rawBody: transaction.rawBody
    });
    if (shortCircuit) {
      trace.add("recovery", "host_short_circuit", `命中 host 短路 ${shortCircuit.id}`, {
        short_circuit: shortCircuit.id
      });
      liveRequests.annotate(requestId, { phase: "settling" });
      transaction.status = 200;
      transaction.responseBody = shortCircuit.body;
      transaction.responseHeaders = { "content-type": "application/json" };
      transaction.streamOutcome = "success";
      copyResponseHeaders(transaction.responseHeaders, res);
      for (const [name, value] of Object.entries(routeHeaders)) {
        res.setHeader(name, value);
      }
      res.setHeader("x-compactgate-short-circuit", shortCircuit.id);
      res.writeHead(200);
      res.end(shortCircuit.body);
      return;
    }

    const oauthRequest = { upstream, requestHeaders: transaction.requestHeaders, upstreamBody: transaction.upstreamBody };
    const oauthProvider = await prepareOAuthRequest(config.claude.primary, configStore.oauth, oauthRequest, req.method,
      { req, res, startedAt, timeoutMs: config.timeouts.claude_ms, timeoutMessage: "Claude upstream request timed out." });
    if (res.destroyed) throw new ConfigError("Client disconnected during OAuth preparation.", 499);
    transaction.upstreamBody = oauthRequest.upstreamBody;
    const searchRequest = messagesRequest && !countTokens ? webSearchRequest(transaction.rawBody, "anthropic_messages") : null;
    const send: typeof sendBufferedUpstreamRequest = options => searchRequest && webSearchConfigured(config.web_search_fallback)
      ? sendWithWebSearch(options, {
          request: searchRequest, config: config.web_search_fallback, protocol: upstreamProtocol,
          scopeHash: webSearchScopeHash(["claude", routing?.profileId ?? "", upstreamProtocol, searchRequest.tool.type,
            upstream.toString(), transaction.targetModel, config.claude.primary.proxy_url,
            config.claude.primary.oauth_account_id ?? "",
            upstreamResourceHeaderIdentity(transaction.requestHeaders, transaction.sensitiveHeaderNames, Boolean(oauthProvider))]),
          scope: { route: "claude", protocol: upstreamProtocol, tool_type: searchRequest.tool.type,
            model: transaction.targetModel ?? null, host: upstream.host },
          capabilities: logger.webSearchCapabilities, codexOAuth: oauthProvider === "openai-codex",
          onRecovery: value => { transaction.webSearchRecovery = value; },
          onModelResult: value => { searchHealthResult = value; },
          onModelRequest: value => { transaction.upstreamBody = value; searchHealthResult = null; },
          sendModelRound: async (options, send) => {
            if (upstreamProtocol !== "openai_responses" || config.primary_failover.state_portability !== "recover_on_error" ||
                !analyzeProviderState(options.body).hasProviderOwnedState) return { result: await send(options), body: options.body };
            const recovered = await sendRecoveringResponsesRequest({ ...options,
              send: attempt => send({ ...options, ...attempt }), canonicalBody: options.body,
              canonicalFidelity: searchRecoveryFidelity, targetStateDomain: upstream.origin,
              proxyUrl: options.proxyUrl ?? "", writeResponse: false, visibleRetryMode: "turn", startGenericRecovery: () => null });
            if (recovered.trigger) {
              searchRecoveryFidelity = lowerFidelity(searchRecoveryFidelity, recovered.attempts.at(-1)?.compiled.fidelity ?? "exact");
              Object.assign(options.extraResponseHeaders, {
                "x-compactgate-state-recovery": recovered.unavailable ? "unavailable" : "recovered",
                "x-compactgate-context-fidelity": searchRecoveryFidelity
              });
            }
            return recovered;
          },
          prepareModelRequest: async options => {
            const request = { upstream: options.upstream, upstreamBody: options.body, requestHeaders: options.requestHeaders };
            await prepareOAuthRequest(config.claude.primary, configStore.oauth, request, req.method,
              { req, res, startedAt, timeoutMs: config.timeouts.claude_ms, timeoutMessage: "Claude upstream request timed out." });
            options.body = request.upstreamBody;
            transaction.requestHeaders = request.requestHeaders;
          },
          onModelUsage: usage => { searchUsage = sumRoundUsage(searchUsage, usage); }
        }, sendBufferedUpstreamRequest)
      : sendBufferedUpstreamRequest(options);
    let upstreamAttempts = 0;
    const completedResult = await send({
      req,
      res,
      upstream,
      startedAt,
      onAttemptStarted: () => {
        upstreamAttempts += 1;
        trace.add("upstream", "attempt_started", `第 ${upstreamAttempts} 次请求上游 ${upstream.host}`, {
          attempt: upstreamAttempts, upstream_host: upstream.host
        });
        liveRequests.annotate(requestId, { phase: "upstream", attempt: upstreamAttempts });
        upstreamAttempted = true;
        if (!modelList) studioEvents.broadcastKeyActivity("claude", routing?.profileId ?? null,
          claudeKeySelection?.keyId ?? enabledApiKeyPool(config.claude.primary)[0]?.id ?? null, configRevision);
      },
      timeoutMs: config.timeouts.claude_ms,
      timeoutMessage: "Claude upstream request timed out.",
      requestHeaders: transaction.requestHeaders,
      proxyUrl: config.claude.primary.proxy_url,
      body: transaction.upstreamBody,
      extraResponseHeaders: routeHeaders,
      requireCompleteJsonResponse: true,
      rejectHtmlResponse: modelList || messagesRequest,
      maxObservedStreamEventBytes: DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES,
      streamProtocol: upstreamProtocol === "anthropic_messages" ? "anthropic" : "openai",
      writeResponse: true,
      responseTransform: !messagesRequest ? undefined : oauthProvider === "openai-codex" && !countTokens
        ? (status, headers) => createCodexResponseTransform(status, headers, transaction.requestType === "stream", true)
          ?? createResponsesToAnthropicResponseTransform(status, headers)
        : upstreamProtocol === "openai_responses"
        ? countTokens
          ? createOpenAiInputTokensToAnthropicResponseTransform
          : createResponsesToAnthropicResponseTransform
        : upstreamProtocol === "openai_chat"
          ? createChatToAnthropicResponseTransform
          : createAnthropicPassthroughResponseTransform
    });
    // An Anthropic upstream is forwarded verbatim apart from a repaired
    // terminator, so every diagnostic has to be read off the upstream stream and
    // never off the repaired one — otherwise the repair would report a truncated
    // upstream as a clean message_stop and hide the failure it compensates for.
    const passthroughUpstream = upstreamProtocol === "anthropic_messages";
    const observedResult = passthroughUpstream
      ? { ...completedResult, clientStreamSummary: null }
      : completedResult;
    applyOpenAiProxyUpstreamResult(transaction, observedResult);

    if (!res.headersSent) {
      copyResponseHeaders(completedResult.clientResponseHeaders ?? completedResult.responseHeaders, res);
      for (const [name, value] of Object.entries(routeHeaders)) {
        res.setHeader(name, value);
      }
      res.writeHead(completedResult.status);
      res.end(completedResult.clientResponseBody ?? completedResult.responseBody);
    }

    const responseWasTransformed = (!passthroughUpstream || transaction.webSearchRecovery != null) &&
      completedResult.clientResponseHeaders !== null &&
      completedResult.clientResponseHeaders !== undefined;
    const clientResult = responseWasTransformed
      ? { ...completedResult, streamSummary: completedResult.clientStreamSummary ?? null }
      : completedResult;
    const clientResponseHeaders = responseWasTransformed ? completedResult.clientResponseHeaders! : transaction.responseHeaders;
    transaction.requestType = responseTransport(clientResponseHeaders) ?? transaction.requestType;
    transaction.usage = extractProxyUsage(completedResult, responseWasTransformed);
    if (transaction.requestMetadata.requestType === "stream" || transaction.requestType === "stream") {
      transaction.errorSummary ??= responseWasTransformed
        ? summarizeAnthropicStreamFailure(clientResult)
        : upstreamProtocol === "openai_responses" || upstreamProtocol === "openai_chat"
          ? summarizeOpenAiStreamFailure(completedResult)
          : summarizeAnthropicStreamFailure(completedResult);
    }
    const classifiedResult = { ...clientResult, errorSummary: transaction.errorSummary };
    transaction.streamOutcome = !responseWasTransformed && openAiUpstream
      ? classifyOpenAiUpstreamResult(classifiedResult)
      : classifyAnthropicUpstreamResult(classifiedResult);
    trace.add("upstream", "upstream_result",
      `上游 ${completedResult.status}${completedResult.errorSummary ? `：${traceErrorSummary(completedResult.errorSummary)}` : ""}`, {
        status: completedResult.status,
        stream_outcome: transaction.streamOutcome,
        first_token_ms: completedResult.firstTokenMs,
        error: traceErrorSummary(completedResult.errorSummary)
      });
    liveRequests.annotate(requestId, { phase: "settling" });
  } catch (error) {
    if (error instanceof UpstreamRequestError) {
      applyUpstreamFailureToTransaction(transaction, error.details);
    }
    transaction.status = error instanceof ConfigError ? error.status ?? 400 : error instanceof ProtocolConversionError
      ? error.status
      : error instanceof RequestBodyTooLargeError
        ? 413
        : 502;
    transaction.errorSummary = summaryForError(error);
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
          : error instanceof UnsupportedClientProtocolError
          ? { type: "invalid_request_error", code: "unsupported_protocol", message: transaction.errorSummary }
          : transaction.errorSummary,
        request_id: requestId
      });
    } else {
      res.destroy(error instanceof Error ? error : new Error(transaction.errorSummary));
    }
  } finally {
    liveRequests.end(requestId);
    if (searchUsage) transaction.usage = searchUsage;
    if (claudeKeyPool && routing && !modelList) {
      if (searchHealthResult && transaction.webSearchRecovery?.outcome === "failed") {
        const health = searchHealthResult as BufferedUpstreamResult;
        claudeKeyPool.recordResult(claudeKeySelection, { status: health.status, errorSummary: health.errorSummary,
          accountFailure: extractUpstreamAccountFailure(health),
          responseHeaders: health.responseHeaders, firstTokenMs: health.firstTokenMs,
          streamOutcome: config.claude.primary.upstream_protocol === "anthropic_messages"
            ? classifyAnthropicUpstreamResult(health) : classifyOpenAiUpstreamResult(health) });
      } else {
      claudeKeyPool.recordResult(
        claudeKeySelection,
        upstreamAttempted ? {
          status: transaction.status,
          accountFailure: transaction.accountFailure,
          responseHeaders: transaction.responseHeaders ?? {},
          firstTokenMs: transaction.firstTokenMs ?? null,
          streamOutcome: transaction.streamOutcome,
          errorSummary: transaction.errorSummary
        } : null
      );
      }
    }
    const logUrl = new URL(`${upstreamPath}${url.search}`, "http://compactgate.local");
    recordTraceResult(trace, transaction, startedAt);
    await finalizeFromTransaction(transaction, {
      logger,
      captureWriter,
      studioEvents,
      route,
      compactionMode: null,
      compactionDetectionSource: null,
      req,
      url: logUrl,
      startedAt,
      startedAtIso,
      upstream,
      requestId,
      responseModel: transaction.responseModel,
      upstreamBody: transaction.upstreamBody.byteLength > 0
        ? transaction.upstreamBody
        : transaction.rawBody,
      decisionTrace: trace.finish(),
      claudeScene: routing?.scene ?? null,
      profileId: routing?.profileId ?? null,
      profileName: routing?.profileName ?? null,
      persistBody: config.logging.persist_body,
      keyName
    });
  }
}

export function isAnthropicProxyPath(pathname: string): boolean {
  return pathname === ANTHROPIC_PROXY_PREFIX || pathname.startsWith(`${ANTHROPIC_PROXY_PREFIX}/`);
}

function buildOpenAiRequestHeaders(
  headers: IncomingMessage["headers"],
  apiKey: string | null,
  extraHeaders: Record<string, string>
): Record<string, string> {
  const next = buildUpstreamHeaders(headers, apiKey, extraHeaders);
  next["accept-encoding"] = "identity";
  for (const name of Object.keys(next)) {
    if (
      name.startsWith("anthropic-") ||
      name === "x-api-key" ||
      name === "x-anthropic-api-key"
    ) {
      delete next[name];
    }
  }
  return next;
}

function claudeKeyReasonLabel(reason: ClaudeKeySelectionReason | undefined): string {
  switch (reason) {
    case "rotation_opt_out": return "固定首个密钥";
    case "session_pin": return "会话粘性";
    case "priority_fill": return "优先级按序";
    case "priority_spread": return "优先级轮转";
    case "recovering": return "候选均在冷却，选择最早恢复";
    case "model_not_available": return "模型访问策略拒绝";
    default: return "默认";
  }
}
