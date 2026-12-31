/**
 * Shared OpenAI proxy helpers used by both the primary and compact flows.
 * This module sits below `openai-proxy-primary.ts` / `openai-proxy-compact.ts`
 * and must not import them or the public entry module.
 */

import type { IncomingHttpHeaders } from "node:http";
import { profileIdHeader } from "./profile-id-header.js";
import type { ProviderStatePortabilityLog } from "../shared/types.js";
import { type CachedCompactResponse } from "./compaction-bridge.js";
import { ConfigRevisionError } from "./config.js";
import { FileCommitError } from "./config-file-repository.js";
import type { OAuthProviderId } from "../shared/oauth.js";
import { createCodexResponseTransform } from "./oauth-response.js";
import { type PrimaryRouteResult, type PrimaryRouteSelection } from "./primary-failover.js";
import { type OpenAiProxyPlan } from "./openai-proxy-plan.js";
import { type RequestScopedProfile } from "./request-profile.js";
import { createOpenAiProxyTransactionState, extractProxyUsage, type OpenAiProxyTransactionState } from "./openai-proxy-transaction.js";
import { type OpenAiRequestClassification } from "./routing.js";
import { broadcastRuntimeSnapshot, type ServerRuntime } from "./server-runtime.js";
import { DecisionTraceCollector } from "./decision-trace.js";
import { classifyAnthropicUpstreamResult, classifyOpenAiUpstreamResult, summarizeOpenAiStreamFailure, summarizeAnthropicStreamFailure, type BufferedUpstreamResult, type UpstreamResponseTransform } from "./upstream-client.js";
import { createAnthropicToResponsesCompactionResponseTransform, createAnthropicToResponsesResponseTransform, createChatToResponsesCompactionResponseTransform, createChatToResponsesResponseTransform } from "./protocol-stream.js";
import { type ProviderStateAnalysis } from "./provider-state-portability.js";
import type { ProviderStateMigrationResult } from "./provider-state-migration.js";
import { hashStateDomain } from "./provider-state-domain.js";

export interface OpenAiRequestScope {
  requestId: string;
  startedAtIso: string;
  startedAt: number;
  checkpointGeneration: number | null;
  requestProfile: RequestScopedProfile | null;
  pendingSyncs: Promise<void>[];
  trace: DecisionTraceCollector;
}

export function buildProviderStatePortabilityLog(input: {
  enabled: boolean;
  conversationHash: string | null;
  sourceProfileId: string | null;
  targetProfileId: string | null;
  sourceStateDomain: string | null;
  targetStateDomain: string;
  targetStateFreeSuccess: boolean;
  analysis: ProviderStateAnalysis;
  recovery: ProviderStateMigrationResult | null;
}): ProviderStatePortabilityLog {
  const decision: ProviderStatePortabilityLog["decision"] = !input.analysis.hasProviderOwnedState
    ? "not_applicable"
    : !input.enabled
      ? "disabled"
      : input.recovery?.trigger
        ? "recovery"
        : "observed";
  return {
    decision,
    trigger: input.recovery?.trigger ?? "none",
    ...(input.recovery?.unavailable ? { recovery_unavailable: true } : {}),
    target_state_free_success: input.targetStateFreeSuccess,
    conversation_hash: input.conversationHash,
    source_profile_id: input.sourceProfileId,
    target_profile_id: input.targetProfileId,
    source_state_domain_hash: input.sourceStateDomain
      ? hashStateDomain(input.sourceStateDomain)
      : null,
    target_state_domain_hash: hashStateDomain(input.targetStateDomain),
    stateful_item_counts: {
      reasoning: input.analysis.reasoningItemCount,
      encrypted_reasoning: input.analysis.encryptedReasoningItemCount,
      invalid_encrypted_reasoning: input.analysis.invalidEncryptedReasoningItemCount,
      encrypted_agent_messages: input.analysis.encryptedAgentMessageCount,
      encrypted_non_compaction_items: input.analysis.encryptedNonCompactionItemCount,
      compaction: input.analysis.compactionItemCount,
      previous_response_id: input.analysis.previousResponseIdPresent ? 1 : 0
    },
    attempts: (input.recovery?.attempts ?? []).map((attempt) => ({
      strategy: attempt.strategy,
      status: attempt.status,
      error_code: attempt.errorCode,
      ...(attempt.errorEvidence ? { error_family: "provider_state_compatibility" as const, error_evidence: attempt.errorEvidence } : {}),
      body_hash: attempt.bodyHash,
      fidelity: attempt.compiled.fidelity,
      migration_counts: { ...attempt.compiled.metrics }
    }))
  };
}

export async function syncScheduledPrimaryProfile({
  configRevision,
  runtime,
  primarySelection
}: {
  configRevision: string;
  runtime: ServerRuntime;
  primarySelection: PrimaryRouteSelection | null;
}): Promise<void> {
  const { configStore } = runtime;
  const selectedProfileId = primarySelection?.profileId;
  if (!selectedProfileId) {
    return;
  }

  // Other writes may have landed while this request prepared its upstream.
  // This live check avoids unnecessary work; the queued revision check below
  // is authoritative for writes that have started but not committed yet.
  const current = configStore.get();
  if (
    !current.primary_failover.auto_schedule ||
    selectedProfileId === (current.profile_scopes?.codex?.active_profile_id ?? null)
  ) {
    return;
  }

  // Something wrote the config after this request took its snapshot — an
  // operator applying a profile in Studio, or another request's own sync. That
  // decision is newer than this selection, so leave it alone instead of
  // reverting an explicit choice (and rotating a backup slot to do it).
  if (configStore.revision !== configRevision) {
    return;
  }

  let committed = false;
  try {
    await configStore.applyProfile("codex", selectedProfileId, configRevision);
    committed = true;
  } catch (error) {
    // The chosen upstream remains valid for this request. A newer global
    // choice only makes its automatic synchronization obsolete.
    if (error instanceof ConfigRevisionError) return;
    committed = error instanceof FileCommitError && error.filePath === configStore.getConfigPath();
    throw error;
  } finally {
    if (committed) broadcastRuntimeSnapshot(runtime);
  }
}

/**
 * Picks the upstream->Responses body transform for a plan. `nativeCompaction`
 * selects the compaction variant on the Anthropic path (the caller decides which
 * compaction mode counts as native). `transaction` is read lazily inside the
 * returned factory so the stream flag reflects the request at response time.
 */
export function pickResponseTransform(
  plan: Pick<OpenAiProxyPlan, "upstreamProtocol" | "compactionFallback" | "translateResponses">,
  nativeCompaction: boolean,
  transaction: OpenAiProxyTransactionState,
  oauthProvider: OAuthProviderId | null = null
): ((status: number, headers: IncomingHttpHeaders) => UpstreamResponseTransform | null) | undefined {
  if (!plan.translateResponses) return undefined;
  if (oauthProvider === "openai-codex") {
    return (status, headers) => createCodexResponseTransform(status, headers, transaction.requestType === "stream");
  }
  if (plan.upstreamProtocol === "anthropic_messages") {
    return nativeCompaction
      ? createAnthropicToResponsesCompactionResponseTransform
      : createAnthropicToResponsesResponseTransform;
  }
  if (plan.compactionFallback === "chat_synthesis") {
    return (status, headers) => createChatToResponsesCompactionResponseTransform(
      status,
      headers,
      transaction.requestType === "stream"
    );
  }
  return plan.upstreamProtocol === "openai_chat" ? createChatToResponsesResponseTransform : undefined;
}

/**
 * Derive diagnostics before the outcome so late stream failures also reach
 * failover. Explicit source failures already live in result.errorSummary; terminal
 * completeness here follows the translated client protocol.
 */
export function applyClientResult(
  transaction: OpenAiProxyTransactionState,
  result: BufferedUpstreamResult,
  plan: Pick<OpenAiProxyPlan, "upstreamProtocol">,
  expectStream = false
): void {
  const responseWasTransformed = result.clientResponseHeaders !== null &&
    result.clientResponseHeaders !== undefined;
  const clientResult = responseWasTransformed
    ? { ...result, streamSummary: result.clientStreamSummary ?? null }
    : result;
  transaction.usage = extractProxyUsage(result, responseWasTransformed);
  const anthropic = !responseWasTransformed && plan.upstreamProtocol === "anthropic_messages";
  if (clientResult.streamSummary || expectStream) {
    transaction.errorSummary ??= anthropic
      ? summarizeAnthropicStreamFailure(clientResult)
      : summarizeOpenAiStreamFailure(clientResult);
  }
  const classifiedResult = { ...clientResult, errorSummary: transaction.errorSummary };
  transaction.streamOutcome = anthropic
    ? classifyAnthropicUpstreamResult(classifiedResult)
    : classifyOpenAiUpstreamResult(classifiedResult);
}

export function compactionResponseHeaders(
  classification: OpenAiRequestClassification
): Record<string, string> {
  return classification.route === "compact"
    ? { "x-compactgate-compaction-mode": classification.compactionMode }
    : {};
}

export function requestProfileResponseHeaders(
  requestProfile: RequestScopedProfile | null
): Record<string, string> {
  return requestProfile
    ? {
        ...Object.fromEntries([profileIdHeader(requestProfile.profileId)]),
        "x-compactgate-profile-source": requestProfile.source
      }
    : {};
}

export function applyCachedCompactResponse(
  transaction: ReturnType<typeof createOpenAiProxyTransactionState>,
  cached: CachedCompactResponse
): void {
  transaction.status = cached.status;
  transaction.upstreamStatus = cached.status;
  transaction.streamOutcome = cached.status >= 400 ? "upstream_http_error" : "success";
  transaction.responseBody = cached.responseBody;
  transaction.responseBodyTruncated = false;
  transaction.responseHeaders = cached.responseHeaders;
  // Compact replays the original wire response; normalized content is only used when building the bridge.
  transaction.clientResponseBody = null;
  transaction.clientResponseHeaders = null;
  transaction.compactResponseNormalized = cached.compactResponseNormalized;
  transaction.compactResponseNormalizeReason = cached.compactResponseNormalizeReason;
  transaction.compactResponseSyntheticSource = cached.compactResponseSyntheticSource;
  // A replay has no new upstream response sample.
  transaction.firstTokenMs = null;
  transaction.generationSample = null;
}

/** Primary failover result recorded from a finished proxy transaction. */
export function primaryResultFromTransaction(transaction: OpenAiProxyTransactionState): PrimaryRouteResult {
  return {
    status: transaction.status,
    accountFailure: transaction.accountFailure,
    errorSummary: transaction.errorSummary,
    streamOutcome: transaction.streamOutcome,
    responseBody: transaction.responseBody,
    responseHeaders: transaction.responseHeaders,
    firstTokenMs: transaction.firstTokenMs,
    usage: transaction.usage
  };
}
