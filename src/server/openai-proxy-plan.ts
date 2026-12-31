import type { IncomingHttpHeaders } from "node:http";
import { prepareCrossProtocolSearch } from "./web-search-fallback.js";
import type { CompactGateConfig, RouteKind, UpstreamProtocol } from "../shared/types.js";
import {
  CompactionBridgeScope,
  CompactionBridgeStore,
  UnresolvedCompactionStateError
} from "./compaction-bridge.js";
import { enabledApiKeyPool, resolveRouteCredential } from "./credentials.js";
import { assertModelAccessAllowed, ModelAccessDeniedError, routeModelAccessLayer } from "./model-access.js";
import { appendHeaderToken, buildUpstreamHeaders, parseJsonRecord } from "./http-utils.js";
import { applyHostBodyQuirks, applyHostQuirks, type HostBodyQuirkContext } from "./host-quirks.js";
import { applyClientIdentityUserAgent, isNativeCliRequest } from "./client-identity.js";
import type { ClientIdentityStore } from "./client-identity-store.js";
import { analyzeProviderState, lowerFidelity, type CompileProviderStateOptions, type ProviderStateFidelity } from "./provider-state-portability.js";
import {
  buildAnthropicUpstreamHeaders,
  buildClaudeUpstreamUrl
} from "./claude-models.js";
import {
  PrimaryFailoverState,
  primaryRouteRequestContextFromBody,
  type PrimaryRouteSelection
} from "./primary-failover.js";
import {
  buildUpstreamUrl,
  compactUpstreamBaseUrl,
  compactUpstreamProtocol,
  deriveCompactModel,
  isProtocolConversionRequest,
  rewriteCompactBody,
  rewritePrimaryBody,
  upstreamPathForEndpoint
} from "./routing.js";
import {
  responsesRequestToChat,
  responsesRemoteV2CompactionToChat,
  responsesCompactRequestToAnthropic,
  responsesRequestToAnthropic
} from "./protocol-conversion.js";

const ANTHROPIC_COMPACTION_BETA = "compact-2026-01-12";

export interface OpenAiProxyPlan {
  route: RouteKind;
  upstream: URL;
  timeoutMs: number;
  timeoutMessage: string;
  requestHeaders: Record<string, string>;
  upstreamBody: Buffer;
  responsesRequestBody?: Buffer;
  sourceModel: string | null;
  targetModel: string | null;
  compactBridgeReplacements: number;
  compactBridgeScope: CompactionBridgeScope | null;
  primarySelection: PrimaryRouteSelection | null;
  upstreamProtocol: UpstreamProtocol;
  sensitiveHeaderNames: string[];
  proxyUrl: string;
  compactionFallback: "chat_synthesis" | null;
  translateResponses: boolean;
  recoveredContextFidelity?: ProviderStateFidelity;
}

export function buildPrimaryOpenAiProxyPlan({
  config,
  url,
  headers,
  rawBody,
  endpoint,
  method = "POST",
  compactionBridge,
  primaryFailover,
  preserveRemoteV2State = false,
  primarySelectionOverride,
  reservePrimarySelection = true,
  synthesizeRemoteV2Compaction = false,
  clientIdentity,
  restoreCompaction
}: {
  config: CompactGateConfig;
  url: URL;
  headers: IncomingHttpHeaders;
  rawBody: Buffer;
  endpoint: string;
  method?: string;
  compactionBridge: CompactionBridgeStore;
  primaryFailover: PrimaryFailoverState;
  preserveRemoteV2State?: boolean;
  primarySelectionOverride?: PrimaryRouteSelection;
  reservePrimarySelection?: boolean;
  synthesizeRemoteV2Compaction?: boolean;
  clientIdentity?: ClientIdentityStore;
  restoreCompaction?: CompileProviderStateOptions["recoverCompaction"];
}): OpenAiProxyPlan {
  const primarySelection = primarySelectionOverride ?? primaryFailover.preview(
    config,
    primaryRouteRequestContextFromBody(rawBody, headers, endpoint, "primary", method)
  );
  const selectedPrimaryConfig = primarySelection.config;
  const topKey = enabledApiKeyPool(selectedPrimaryConfig.primary)[0];
  const keyModelOverride = topKey?.model_override?.trim() || "";
  const routeModelOverride = selectedPrimaryConfig.primary.model_override ?? "";
  const effectiveModelOverride = keyModelOverride || routeModelOverride;
  const modelConfig = effectiveModelOverride === routeModelOverride
    ? selectedPrimaryConfig
    : { ...selectedPrimaryConfig, primary: { ...selectedPrimaryConfig.primary, model_override: effectiveModelOverride } };
  const modelRewrite = rewritePrimaryBody(rawBody, modelConfig, endpoint);
  if (primarySelection.reason === "model_not_available") {
    throw new ModelAccessDeniedError(
      primarySelection.modelAccessError ?? `Model "${modelRewrite.targetModel ?? ""}" is not available.`,
      modelRewrite.targetModel
    );
  }
  assertPlanModelAccess(
    "primary",
    selectedPrimaryConfig.primary,
    modelRewrite.targetModel,
    primarySelection.keyModelAccess,
    primarySelection.keyLabel,
    primarySelection.keyId
  );
  const sourceModel = modelRewrite.sourceModel;
  const compactBridgeScope: CompactionBridgeScope = {
    compactUpstream: compactUpstreamBaseUrl(config),
    sourceModel,
    targetModel: sourceModel ? deriveCompactModel(sourceModel, modelConfig) : null
  };
  const upstreamProtocol = selectedPrimaryConfig.primary.upstream_protocol;
  const translateResponses = isProtocolConversionRequest(method, endpoint, "openai");
  const upstreamPath = upstreamPathForEndpoint(method, url.pathname, "openai", upstreamProtocol);
  const splitCompactMode = config.compact.upstream_mode === "split";
  const preserveProviderState = preserveRemoteV2State && upstreamProtocol === "openai_responses";
  const chatCompactionFallback = synthesizeRemoteV2Compaction && upstreamProtocol === "openai_chat";
  const continuation = translateResponses && upstreamProtocol !== "openai_responses" && primarySelection.context.previousResponseId
    ? restoreCompaction?.(modelRewrite.body)
    : null;
  const bodyWithHistory = continuation?.body ?? modelRewrite.body;
  const bridgeOptions = {
    includeStandardFallbacks: splitCompactMode,
    includeSyntheticFallbacks: true,
    allowReadableFallback: splitCompactMode
  };
  let bridgeResult = !translateResponses || preserveProviderState
    ? {
        body: bodyWithHistory,
        replacedCompactionCount: 0,
        remainingCompactionCount: 0
      }
    : compactionBridge.rewritePrimaryBody(bodyWithHistory, compactBridgeScope, bridgeOptions);
  let recoveredContextFidelity = continuation?.fidelity;
  if (bridgeResult.replacedCompactionCount > 0) {
    recoveredContextFidelity = lowerFidelity(continuation?.fidelity ?? "exact", "summary");
  }
  if (upstreamProtocol !== "openai_responses" && bridgeResult.remainingCompactionCount > 0) {
    const recovered = restoreCompaction?.(bodyWithHistory);
    if (!recovered) {
      throw new UnresolvedCompactionStateError(bridgeResult.remainingCompactionCount);
    }
    const recoveredBridge = compactionBridge.rewritePrimaryBody(recovered.body, compactBridgeScope, bridgeOptions);
    const remainingCompactionCount = analyzeProviderState(recoveredBridge.body).compactionItemCount;
    if (remainingCompactionCount > 0) {
      throw new UnresolvedCompactionStateError(remainingCompactionCount);
    }
    recoveredContextFidelity = lowerFidelity(continuation?.fidelity ?? "exact", recovered.fidelity);
    if (recoveredBridge.replacedCompactionCount > 0) {
      recoveredContextFidelity = lowerFidelity(recoveredContextFidelity, "summary");
    }
    bridgeResult = { body: recoveredBridge.body, replacedCompactionCount: bridgeResult.replacedCompactionCount + bridgeResult.remainingCompactionCount,
      remainingCompactionCount: 0 };
  }

  const upstreamBody = chatCompactionFallback
    ? responsesRemoteV2CompactionToChat(bridgeResult.body)
    : translateResponses ? translateOpenAiRequest(prepareCrossProtocolSearch(
        bridgeResult.body, "openai_responses", upstreamProtocol, synthesizeRemoteV2Compaction ? undefined : config.web_search_fallback
      ), upstreamProtocol) : modelRewrite.body;
  const plan = withRequestHeaders(
    headers,
    resolveRouteCredential("primary", selectedPrimaryConfig).apiKey ?? "",
    selectedPrimaryConfig.primary.extra_headers,
    rawBody,
    {
      route: "primary",
      upstream: upstreamProtocol === "anthropic_messages"
        ? buildClaudeUpstreamUrl(selectedPrimaryConfig.primary.base_url, upstreamPath, url.search)
        : buildUpstreamUrl(selectedPrimaryConfig.primary.base_url, upstreamPath, url.search),
      timeoutMs: config.timeouts.primary_ms,
      timeoutMessage: "Primary upstream request timed out.",
      upstreamBody,
      responsesRequestBody: translateResponses && upstreamProtocol !== "openai_responses" ? bridgeResult.body : undefined,
      sourceModel,
      targetModel: modelRewrite.targetModel,
      compactBridgeReplacements: bridgeResult.replacedCompactionCount,
      compactBridgeScope,
      primarySelection,
      upstreamProtocol,
      proxyUrl: selectedPrimaryConfig.primary.proxy_url,
      compactionFallback: chatCompactionFallback ? "chat_synthesis" : null,
      translateResponses,
      recoveredContextFidelity
    },
    clientIdentity
  );
  if (reservePrimarySelection) {
    primaryFailover.reserveSelection(primarySelection, config.primary_failover.auto_schedule);
  }
  return plan;
}

export function buildCompactOpenAiProxyPlan({
  config,
  url,
  headers,
  rawBody,
  nativeCompaction,
  clientIdentity,
  restoreCompaction,
  skipModelAccessCheck = false
}: {
  config: CompactGateConfig;
  url: URL;
  headers: IncomingHttpHeaders;
  rawBody: Buffer;
  nativeCompaction: boolean;
  clientIdentity?: ClientIdentityStore;
  restoreCompaction?: CompileProviderStateOptions["recoverCompaction"];
  /** True when the failover scheduler already enforced route + key policies. */
  skipModelAccessCheck?: boolean;
}): OpenAiProxyPlan {
  const field = config.compact.upstream_mode === "split" ? "compact" : "primary";
  const routeConfig = field === "compact" ? config.compact : config.primary;
  const keyModelOverride = enabledApiKeyPool(routeConfig)[0]?.model_override?.trim() || "";
  const effectiveConfig = keyModelOverride
    ? { ...config, compact: { ...config.compact, model_mode: "custom" as const, model_override: keyModelOverride } }
    : config;
  const rewrite = rewriteCompactBody(rawBody, effectiveConfig);
  if (!skipModelAccessCheck) {
    assertPlanModelAccess(field, routeConfig, rewrite.targetModel);
  }
  const upstreamProtocol = compactUpstreamProtocol(config.compact.upstream_mode === "split"
    ? config.compact.upstream_protocol
    : config.primary.upstream_protocol);
  const recovered = upstreamProtocol !== "openai_responses" ? restoreCompaction?.(rewrite.body) : null;
  const responsesBody = recovered?.body ?? rewrite.body;
  const summaryInput = upstreamProtocol !== "openai_responses" && analyzeProviderState(responsesBody).compactionItemCount > 0;
  const upstreamBody = translateCompactOpenAiRequest(responsesBody, upstreamProtocol, nativeCompaction);
  const upstreamPath = upstreamProtocol === "anthropic_messages" ? "/v1/messages" : url.pathname;
  const credential = resolveRouteCredential("compact", config);
  const upstreamConfig = config.compact.upstream_mode === "split" ? config.compact : config.primary;
  const plan = withRequestHeaders(headers, credential.apiKey, upstreamConfig.extra_headers, rawBody, {
    route: "compact",
    upstream: upstreamProtocol === "anthropic_messages"
      ? buildClaudeUpstreamUrl(compactUpstreamBaseUrl(config), upstreamPath, url.search)
      : buildUpstreamUrl(compactUpstreamBaseUrl(config), upstreamPath, url.search),
    timeoutMs: config.timeouts.compact_ms,
    timeoutMessage: "Compact upstream request timed out.",
    upstreamBody,
    responsesRequestBody: upstreamProtocol !== "openai_responses" ? responsesBody : undefined,
    recoveredContextFidelity: summaryInput ? lowerFidelity(recovered?.fidelity ?? "exact", "summary") : recovered?.fidelity,
    sourceModel: rewrite.sourceModel,
    targetModel: rewrite.targetModel,
    compactBridgeReplacements: recovered ? analyzeProviderState(rewrite.body).compactionItemCount : 0,
    compactBridgeScope: {
      compactUpstream: compactUpstreamBaseUrl(config),
      sourceModel: rewrite.sourceModel,
      targetModel: rewrite.targetModel
    },
    primarySelection: null,
    upstreamProtocol,
    proxyUrl: upstreamConfig.proxy_url,
    compactionFallback: null,
    translateResponses: true
  }, clientIdentity);
  if (config.compact.upstream_mode === "split" && !credential.apiKeyConfigured) {
    delete plan.requestHeaders.authorization;
  }
  return plan;
}

function assertPlanModelAccess(
  field: "primary" | "compact",
  route: CompactGateConfig["primary"] | CompactGateConfig["compact"],
  model: string | null,
  keyModelAccess?: CompactGateConfig["primary"]["model_access"],
  keyLabel?: string | null,
  keyId?: string | null
): void {
  const topKey = enabledApiKeyPool(route)[0];
  const keyPolicy = keyModelAccess ?? topKey?.model_access;
  const keyLabelText = keyModelAccess ? (keyLabel || keyId || "key") : topKey ? (topKey.label || topKey.id) : null;
  assertModelAccessAllowed([
    routeModelAccessLayer(field, route.model_access),
    ...(keyPolicy ? [{ label: `${field}.api_keys[${keyLabelText}].model_access`, policy: keyPolicy }] : [])
  ], model);
}

function withRequestHeaders(
  headers: IncomingHttpHeaders,
  apiKey: string | null,
  extraHeaders: Record<string, string>,
  rawBody: Buffer,
  plan: Omit<OpenAiProxyPlan, "requestHeaders" | "sensitiveHeaderNames">,
  clientIdentity?: ClientIdentityStore
): OpenAiProxyPlan {
  const requestHeaders = plan.upstreamProtocol === "anthropic_messages"
    ? buildAnthropicRequestHeaders(
        headers,
        apiKey,
        extraHeaders,
        parseJsonRecord(plan.upstreamBody)?.context_management !== undefined
      )
    : plan.upstreamProtocol === "openai_chat"
      ? buildOpenAiChatRequestHeaders(headers, apiKey, extraHeaders)
      : buildUpstreamHeaders(headers, apiKey, extraHeaders);
  if (plan.upstreamBody !== rawBody) {
    delete requestHeaders["content-encoding"];
  }
  // The wire protocol decides which CLI to impersonate, not the ingress path: a
  // Responses request that a profile points at an Anthropic upstream leaves here
  // as Messages and must introduce itself as Claude Code. Placed after the
  // protocol-specific header cleanup above so neither strips what this writes,
  // and before host quirks so a quirk can still have the last word.
  applyClientIdentity(requestHeaders, headers, plan.upstreamProtocol, extraHeaders, clientIdentity);
  applyHostQuirks({
    host: plan.upstream.hostname,
    sourceModel: plan.sourceModel,
    targetModel: plan.targetModel,
    headers: requestHeaders
  });
  // A body rewrite is applied last and only on the host actually being called:
  // routing has picked `base_url` by now, but the body was built before that.
  const bodyQuirk: HostBodyQuirkContext = {
    host: plan.upstream.hostname,
    upstreamProtocol: plan.upstreamProtocol,
    body: plan.upstreamBody
  };
  if (applyHostBodyQuirks(bodyQuirk).length > 0) {
    delete requestHeaders["content-encoding"];
  }

  return {
    ...plan,
    upstreamBody: bodyQuirk.body,
    requestHeaders,
    sensitiveHeaderNames: Object.keys(extraHeaders)
  };
}

/**
 * Rewrites `user-agent` for clients that are not themselves a CLI. A real CLI
 * request is already the identity we would synthesize, so it passes through
 * untouched — including its version, which the log and the protocol baseline both
 * read back off the inbound header.
 */
function applyClientIdentity(
  requestHeaders: Record<string, string>,
  inboundHeaders: IncomingHttpHeaders,
  upstreamProtocol: UpstreamProtocol,
  extraHeaders: Record<string, string>,
  clientIdentity: ClientIdentityStore | undefined
): void {
  if (!clientIdentity) {
    return;
  }

  const kind = upstreamProtocol === "anthropic_messages" ? "claude" : "codex";
  if (isNativeCliRequest(kind, inboundHeaders)) {
    return;
  }

  applyClientIdentityUserAgent(
    requestHeaders,
    clientIdentity.userAgentFor(kind),
    Object.keys(extraHeaders)
  );
}

function translateOpenAiRequest(body: Buffer, protocol: UpstreamProtocol): Buffer {
  if (protocol === "openai_responses") {
    return body;
  }
  if (protocol === "anthropic_messages") {
    return responsesRequestToAnthropic(body);
  }
  return responsesRequestToChat(body);
}

function translateCompactOpenAiRequest(
  body: Buffer,
  protocol: Exclude<UpstreamProtocol, "openai_chat">,
  nativeCompaction: boolean
): Buffer {
  if (protocol === "openai_responses") {
    return body;
  }
  return nativeCompaction
    ? responsesCompactRequestToAnthropic(body)
    : responsesRequestToAnthropic(body);
}

function buildAnthropicRequestHeaders(
  headers: IncomingHttpHeaders,
  apiKey: string | null,
  extraHeaders: Record<string, string>,
  compaction: boolean
): Record<string, string> {
  const next = buildAnthropicUpstreamHeaders(headers, apiKey, extraHeaders);
  next["anthropic-version"] ||= "2023-06-01";
  next["accept-encoding"] = "identity";
  if (compaction) {
    next["anthropic-beta"] = appendHeaderToken(next["anthropic-beta"], ANTHROPIC_COMPACTION_BETA);
  }
  for (const name of Object.keys(next)) {
    if (name.startsWith("x-codex-") || name.startsWith("openai-")) {
      delete next[name];
    }
  }
  return next;
}

function buildOpenAiChatRequestHeaders(
  headers: IncomingHttpHeaders,
  apiKey: string | null,
  extraHeaders: Record<string, string>
): Record<string, string> {
  const next = buildUpstreamHeaders(headers, apiKey, extraHeaders);
  next["accept-encoding"] = "identity";
  for (const name of Object.keys(next)) {
    if (name.startsWith("x-codex-")) {
      delete next[name];
    }
  }
  return next;
}


