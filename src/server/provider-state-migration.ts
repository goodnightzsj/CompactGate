import type { BufferedUpstreamResult } from "./upstream-client.js";
import type { ProviderStatePortabilityLog } from "../shared/types.js";
import { isRecord, parseJsonRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import { classifyProviderStateFailure, type ProviderStateFailure } from "./provider-state-errors.js";
import {
  analyzeProviderState,
  compileProviderStateAttempt,
  hashProviderStateBody,
  lowerFidelity,
  failureTargetsCompaction,
  hasStoredProviderStateReferences,
  recoverCompactionItemIds,
  serializeRecoveryState,
  stripCompactionItemIds,
  ProviderStateRecoveryUnavailableError,
  type CompileProviderStateOptions,
  type CompiledProviderStateAttempt,
  type ProviderStateBaseStrategy,
  type ProviderStateErrorCode,
  type ProviderStateFidelity,
  type ProviderStateStrategy
} from "./provider-state-portability.js";
import type { ProviderStateRecoveryPolicy } from "./provider-state-recovery-store.js";
import { isEligibleGenericProviderStateFailure } from "./provider-state-evidence.js";

export type ProviderStateRecoveryTrigger = Exclude<ProviderStatePortabilityLog["trigger"], "none">;

export interface ProviderStateMigrationAttempt {
  strategy: ProviderStateStrategy;
  bodyHash: string;
  status: number;
  errorCode: ProviderStateErrorCode | null;
  errorEvidence?: "confirmed" | "candidate";
  compiled: CompiledProviderStateAttempt;
}

export interface ProviderStateMigrationResult {
  result: BufferedUpstreamResult;
  body: Buffer;
  attempts: ProviderStateMigrationAttempt[];
  trigger: ProviderStateRecoveryTrigger | null;
  unavailable?: boolean;
  policy?: ProviderStateRecoveryPolicy;
}

interface RunProviderStateMigrationOptions {
  canonicalBody: Buffer;
  canonicalFidelity?: ProviderStateFidelity;
  targetStateDomain: string;
  recoverCompaction?: CompileProviderStateOptions["recoverCompaction"];
  cachedPolicy?: ProviderStateRecoveryPolicy | null;
  allowVisibleHistoryRetry?: boolean;
  hasConfirmedWindow?: () => boolean;
  canReplay: () => boolean;
  startGenericRecovery: (
    result: BufferedUpstreamResult,
    afterErrorSpecificRepair: boolean
  ) => Exclude<ProviderStateRecoveryTrigger, "explicit_400"> | null;
  send: (
    body: Buffer,
    strategy: ProviderStateStrategy,
    priorStrategy: ProviderStateBaseStrategy,
    compiled: CompiledProviderStateAttempt,
    recoverySource: "cached" | "recovered" | null
  ) => Promise<BufferedUpstreamResult>;
}

const MAX_PROVIDER_STATE_ATTEMPTS = 4;

export async function runProviderStateMigration(
  options: RunProviderStateMigrationOptions
): Promise<ProviderStateMigrationResult> {
  const compactionCount = analyzeProviderState(options.canonicalBody).compactionItemCount;
  const attemptedBodyHashes = new Set<string>();
  const attemptedStrategies = new Set<ProviderStateStrategy>();
  const attempts: ProviderStateMigrationAttempt[] = [];
  let finalResult: BufferedUpstreamResult | null = null;
  let finalBody = options.canonicalBody;
  const cached = options.cachedPolicy && !options.hasConfirmedWindow?.() ? options.cachedPolicy : null;
  let strategy: ProviderStateStrategy = cached?.failure ? "error_400" : cached?.base ?? "original";
  let priorStrategy: ProviderStateBaseStrategy = cached?.base ?? "original";
  let errorCode: ProviderStateErrorCode | undefined = cached?.failure?.code ?? undefined;
  let trigger: ProviderStateRecoveryTrigger | null = cached ? "cached_recovery" : null;
  let genericRecoveryStarted = false;
  let genericRecoveryEvaluated = false;
  let genericProbeAuthorized = false;
  let resourceRepair: Set<string> | "all" | null = cached?.stripCompactionIds ? "all" : null;
  let failure: ProviderStateFailure | undefined = cached?.failure ?? undefined;
  let rejectedCompaction = cached?.rejectedCompaction ?? false;
  let checkpointRecovery = cached?.checkpointRecovery;
  let pendingIdProbe: { hash: string; freshMixedRejection?: boolean } | undefined;
  let visibleHistorySeal: string | undefined;
  let requiredCheckpointSeal: string | undefined;
  let requestLocal = false;
  let requireMaterial = false;
  const priorEncryptedFailures = [...cached?.priorEncryptedFailures ?? []];
  const finish = (unavailable = false): ProviderStateMigrationResult => {
    if (!finalResult) throw new Error("Provider-state recovery produced no upstream attempt.");
    const settled = { result: finalResult, body: finalBody, attempts, trigger, ...(unavailable ? { unavailable } : {}) };
    if (requestLocal) return settled;
    return { ...settled, policy: {
      base: strategy === "error_400" ? priorStrategy : strategy,
      failure: failure ?? null,
      stripCompactionIds: resourceRepair !== null,
      priorEncryptedFailures, rejectedCompaction, checkpointRecovery, unavailable
    } };
  };

  while (attempts.length < MAX_PROVIDER_STATE_ATTEMPTS) {
    let compiled: CompiledProviderStateAttempt;
    let bodyBeforeIdRepair: Buffer;
    try {
      compiled = compileProviderStateAttempt(options.canonicalBody, {
        strategy, priorStrategy, errorCode, failure, rejectedCompaction, priorEncryptedFailures, checkpointRecovery, requiredCheckpointSeal,
        allowCompactionDrop: attempts.length > 0 && (!requireMaterial || visibleHistorySeal !== undefined), visibleHistorySeal,
        replayConfirmedWindow: trigger === "confirmed_window_retry",
        targetStateDomain: options.targetStateDomain,
        recoverCompaction: options.recoverCompaction
      });
      compiled.fidelity = lowerFidelity(options.canonicalFidelity ?? "exact", compiled.fidelity);
      bodyBeforeIdRepair = compiled.body;
      // Validate checkpoint windows against canonical history before changing outbound IDs.
      if (resourceRepair) {
        const repaired = stripCompactionItemIds(compiled.body, resourceRepair === "all" ? undefined : resourceRepair);
        if (repaired.removedIds) {
          if (attempts.length === 0 && compactionCount === 1 && repaired.removedIds === 1) {
            const target = parseJsonRecord(compiled.body)?.input;
            const seal = Array.isArray(target) ? target.find(item => isRecord(item) && item.type === "compaction" && typeof item.id === "string")?.encrypted_content : null;
            if (typeof seal === "string") pendingIdProbe = { hash: hashProviderStateBody(Buffer.from(seal)) };
          }
          compiled.body = repaired.body;
          compiled.bodyHash = hashProviderStateBody(repaired.body);
          compiled.metrics.providerItemIdsRemoved += repaired.removedIds;
        }
      }
    } catch (error) {
      if (!(error instanceof ProviderStateRecoveryUnavailableError)) throw error;
      if (finalResult) return finish(true);
      // Cached repairs are hints, not a reason to block a fresh upstream attempt.
      strategy = priorStrategy = "original";
      errorCode = undefined;
      failure = undefined;
      rejectedCompaction = false;
      checkpointRecovery = undefined;
      priorEncryptedFailures.length = 0;
      resourceRepair = null;
      trigger = null;
      continue;
    }
    attemptedStrategies.add(strategy);
    if (attemptedBodyHashes.has(compiled.bodyHash)) {
      if (requestLocal) return finish(true);
      if (finalResult && strategy === "error_400" && !resourceRepair && !genericRecoveryEvaluated) {
        genericRecoveryEvaluated = true;
        const genericTrigger = options.startGenericRecovery(finalResult, true);
        if (genericTrigger) {
          trigger ??= genericTrigger;
          genericRecoveryStarted = true;
        }
      }
      const next = nextStrategyAfterDuplicate(strategy, genericRecoveryStarted, attemptedStrategies);
      if (!next) {
        break;
      }
      strategy = next;
      priorStrategy = next;
      errorCode = undefined;
      continue;
    }

    const finalVisibleAttempt = compiled.visibleHistorySeal !== undefined || trigger === "confirmed_window_retry";
    visibleHistorySeal = undefined;
    if (finalVisibleAttempt && !options.canReplay()) return finish();
    attemptedBodyHashes.add(compiled.bodyHash);
    const appliedRepair = compiled.body !== options.canonicalBody || strategy === "cross_domain" || priorStrategy === "cross_domain";
    const recoverySource = attempts.length === 0 && trigger === "cached_recovery" ? "cached" : "recovered";
    const result = await options.send(compiled.body, strategy, priorStrategy, compiled, appliedRepair ? recoverySource : null);
    finalResult = result;
    finalBody = compiled.body;
    let responseFailure = result.deferredProviderStateFailure ?? classifyProviderStateFailure(result.status, result.responseBody, result.responseHeaders);
    const responseErrorCode = responseFailure?.code ?? null;
    const attempt: ProviderStateMigrationAttempt = {
      strategy,
      bodyHash: compiled.bodyHash,
      status: result.status,
      errorCode: responseErrorCode,
      ...(responseFailure ? { errorEvidence: responseFailure.kind === "unclassified_request" ? "candidate" : "confirmed" } : {}),
      compiled
    };
    attempts.push(attempt);

    if (finalVisibleAttempt || result.status < 400 && !responseFailure || result.responseBodyTruncated || !options.canReplay()) {
      return finish();
    }

    const justProbed = pendingIdProbe;
    pendingIdProbe = undefined;
    // Losing the locator permits restoring the just-probed window, not cleaning other seals.
    if ((justProbed || requestLocal) && responseFailure?.kind === "encrypted_content" && !responseFailure.ciphertextHint &&
      !responseFailure.encryptedContentHash && responseFailure.itemId === null && responseFailure.inputIndex === null) {
      requestLocal = true;
      if (!justProbed) return finish(true);
      requiredCheckpointSeal = justProbed.hash;
      requireMaterial = true;
      if (strategy !== "error_400") priorStrategy = strategy;
      strategy = "error_400";
      continue;
    }

    let probeHash: string | undefined;
    const genericCandidate = responseFailure?.kind === "unclassified_request";
    let mixedHint = false;
    if (responseFailure && (genericCandidate || responseFailure.ciphertextHint)) {
      requestLocal = true;
      if (genericCandidate && (compactionCount !== 1 || checkpointRecovery)) return finish(true);
      if (genericCandidate && attempts.length === 1 && strategy === "original" && !cached &&
        options.allowVisibleHistoryRetry !== false && isEligibleGenericProviderStateFailure(result) && options.hasConfirmedWindow?.()) {
        const target = resolveReportedSeal(compiled.body, responseFailure);
        if (!target?.compaction) return finish(true);
        // Earlier confirmed success selects the repair, not the classification of this 400.
        trigger = "confirmed_window_retry";
        strategy = "error_400";
        errorCode = "invalid_encrypted_content";
        failure = { ...responseFailure, encryptedContentHash: target.hash };
        visibleHistorySeal = target.hash;
        continue;
      }
      if (genericCandidate && !genericProbeAuthorized) {
        if (resourceRepair || genericRecoveryEvaluated) return finish();
        genericRecoveryEvaluated = true;
        const gate = options.startGenericRecovery(result, false);
        if (!gate) return finish();
        trigger ??= gate;
        genericProbeAuthorized = true;
      }
      const target = resolveReportedSeal(compiled.body, responseFailure);
      if (!target) return finish(true);
      const exactPosition = responseFailure.inputIndex !== null;
      mixedHint = !exactPosition && !target.sole;
      if (target.compaction) probeHash = target.hash;
      else if (!exactPosition && !target.sole) return finish(true);
      responseFailure = { ...responseFailure, ciphertextHint: undefined, encryptedContentHash: target.hash };
    }
    // Upstream may still name an ID we removed; its position and ciphertext are unchanged.
    let located: ReturnType<typeof locateFailure>;
    let idRepair: ReturnType<typeof recoverCompactionItemIds>;
    try {
      located = locateFailure(bodyBeforeIdRepair, responseFailure);
      if (located === null) return finish();
      const probe = probeHash ? stripCompactionItemIds(compiled.body, new Set([probeHash])) : null;
      idRepair = probe ? (probe.removedIds ? { ...probe, targetHash: probeHash } : null) : recoverCompactionItemIds(compiled.body, responseFailure);
    } catch (error) {
      if (!(error instanceof ProviderStateRecoveryUnavailableError)) throw error;
      return finish(true);
    }
    if (idRepair) {
      if (idRepair.removedIds === 0 || resourceRepair === "all" ||
        (resourceRepair && (!idRepair.targetHash || resourceRepair.has(idRepair.targetHash))) ||
        (responseFailure?.kind === "resource_mismatch" && strategy !== "original") ||
        !options.canReplay()) {
        return finish();
      }
      if (idRepair.targetHash) {
        if (resourceRepair) resourceRepair.add(idRepair.targetHash);
        else resourceRepair = new Set([idRepair.targetHash]);
        pendingIdProbe = { hash: idRepair.targetHash, freshMixedRejection:
          !genericCandidate && mixedHint && attempts.length === 1 && strategy === "original" && !cached };
        if (compactionCount > 1) requestLocal = true;
      } else resourceRepair = "all";
      trigger ??= "explicit_400";
      if (strategy !== "error_400") priorStrategy = strategy;
      strategy = "error_400";
      continue;
    }
    if (genericCandidate) {
      // No decryption evidence: only a complete checkpoint or a readable summary may replace the seal.
      checkpointRecovery = "compaction";
      requireMaterial = true;
      if (strategy !== "error_400") priorStrategy = strategy;
      strategy = "error_400";
      errorCode = undefined;
      continue;
    }
    if (probeHash && mixedHint) requireMaterial = true;
    // Only two explicit rejections of the same seal around a fresh ID-only probe authorize this fallback.
    if (options.allowVisibleHistoryRetry !== false && justProbed?.freshMixedRejection && compactionCount === 1 &&
      responseFailure?.kind === "encrypted_content") {
      const exactLocator = !responseFailure.nonSealParam && responseFailure.itemId === null &&
        (responseFailure.encryptedContentHash !== null || responseFailure.inputIndex !== null);
      const confirmed = probeHash ?? (exactLocator ? resolveReportedSeal(compiled.body, responseFailure)?.hash : null);
      if (confirmed === justProbed.hash) visibleHistorySeal = confirmed;
      else if (responseFailure.nonSealParam || exactLocator) requireMaterial = true;
    }

    if (
      responseErrorCode === "invalid_responses_request" &&
      (compactionCount === 0 ||
        (strategy === "error_400" && errorCode === "invalid_responses_request"))
    ) {
      return finish();
    }

    const compactionOnlyFailure = responseErrorCode === "invalid_encrypted_content" &&
      responseFailure?.itemId == null && responseFailure?.inputIndex == null && responseFailure?.encryptedContentHash == null &&
      failureTargetsCompaction(parseJsonRecord(compiled.body) ?? {}, responseFailure ?? undefined);
    if (responseErrorCode) {
      if (responseErrorCode === "previous_response_not_found") checkpointRecovery = "continuation";
      else if (checkpointRecovery !== "continuation" && responseErrorCode === "invalid_responses_request") {
        checkpointRecovery = "compaction";
      }
      trigger ??= "explicit_400";
      if (strategy !== "error_400") priorStrategy = strategy;
      if (errorCode === "invalid_encrypted_content" && failure) priorEncryptedFailures.push(failure);
      strategy = "error_400";
      errorCode = responseErrorCode;
      failure = located.pop();
      priorEncryptedFailures.push(...located);
      rejectedCompaction ||= compactionOnlyFailure;
      continue;
    }

    // A resource-ID experiment can continue only for an explicit state failure, never a generic destructive fallback.
    if (resourceRepair) return finish();
    if (genericRecoveryStarted && !isEligibleGenericProviderStateFailure(result)) return finish();

    if (!genericRecoveryStarted && !genericRecoveryEvaluated) {
      genericRecoveryEvaluated = true;
      const genericTrigger = options.startGenericRecovery(result, strategy === "error_400");
      if (genericTrigger) {
        trigger ??= genericTrigger;
        genericRecoveryStarted = true;
      }
    }

    if (genericRecoveryStarted) attempt.errorEvidence ??= "candidate";
    const next = nextStrategyAfterFailure(strategy, genericRecoveryStarted, attemptedStrategies);
    if (!next) {
      return finish();
    }
    strategy = next;
    priorStrategy = next;
    errorCode = undefined;
  }

  return finish();
}

// A single masked value can nominate an ID-only probe, not authorize dropping opaque history.
// Search only actual protocol seals, never free text, tool arguments, or tool output.
function resolveReportedSeal(body: Buffer, failure: ProviderStateFailure) {
  const parsed = parseJsonRecord(body);
  if (!parsed || !Array.isArray(parsed.input)) return null;
  if (failure.inputIndex === null && (parsed.store !== false || hasStoredProviderStateReferences(parsed))) return null;
  const reported = failure.ciphertextHint?.mask;
  const hint = reported?.match(/^([\w+/=-]{4,64})\.\.\.([\w+/=-]{4,64})$/);
  const completeJwe = reported !== undefined && /^[\w-]+\.[\w-]*\.[\w-]+\.[\w-]+\.[\w-]+$/.test(reported);
  if (failure.ciphertextHint && !hint && !completeJwe) return null;
  let count = 0;
  let matches = 0;
  let value = "";
  let compaction = false;
  const visit = (seal: unknown, index: number, isCompaction: boolean, block?: number) => {
    count++;
    if (typeof seal !== "string" || !seal) return;
    if (completeJwe) {
      if (seal !== reported) return;
    } else if (hint) {
      if (seal.length <= hint[1].length + hint[2].length || !seal.startsWith(hint[1]) || !seal.endsWith(hint[2])) return;
    } else if (!isCompaction || failure.inputIndex !== null && index !== failure.inputIndex ||
      failure.encryptedContentHash !== null && hashProviderStateBody(Buffer.from(seal)) !== failure.encryptedContentHash) return;
    matches++;
    const param = failure.ciphertextHint?.param;
    const path = `input[${index}]`;
    if (param != null && param !== "" && param !== path &&
        param !== (block === undefined ? path : `${path}.content[${block}]`) + ".encrypted_content") return;
    value = seal;
    compaction = isCompaction;
  };
  for (const [i, item] of parsed.input.entries()) {
    if (!isRecord(item)) continue;
    if (Object.hasOwn(item, "encrypted_content") || item.type === "compaction") visit(item.encrypted_content, i, item.type === "compaction");
    if (item.type === "agent_message" && Array.isArray(item.content)) {
      for (const [j, block] of item.content.entries()) {
        if (isRecord(block) && block.type === "encrypted_content") visit(block.encrypted_content, i, false, j);
      }
    }
  }
  return matches === 1 && value ? { hash: hashProviderStateBody(Buffer.from(value)), compaction, sole: count === 1 } : null;
}

function locateFailure(body: Buffer, failure: ProviderStateFailure | null): ProviderStateFailure[] | null {
  if (!failure) return [];
  const stable = { ...failure, itemId: null, inputIndex: null, contentIndex: undefined, topLevelEncryptedContent: undefined };
  const input = parseProtocolRecord(body)?.input;
  const item = Array.isArray(input) ? failure.inputIndex !== null ? input[failure.inputIndex]
    : input.find(item => isRecord(item) && failure.itemId !== null && item.id === failure.itemId) : null;
  // Conflicting evidence must stop before either coordinate-based ID repair or hash-based cleanup.
  if (failure.kind === "encrypted_content" && (
    failure.nonSealParam && failure.contentIndex === undefined ||
    (failure.inputIndex !== null || failure.itemId !== null) &&
      (!isRecord(item) || failure.itemId !== null && item.id !== failure.itemId ||
        failure.topLevelEncryptedContent && !Object.hasOwn(item, "encrypted_content"))
  )) return null;
  if (failure.contentIndex !== undefined) {
    const block = isRecord(item) && item.type === "agent_message" && Array.isArray(item.content) ? item.content[failure.contentIndex] : null;
    if (!isRecord(block) || block.type !== "encrypted_content" || typeof block.encrypted_content !== "string") return null;
  }
  if (!isRecord(item)) return [failure.encryptedContentHash ? stable : failure];
  const blocks = !failure.topLevelEncryptedContent && item.type === "agent_message" && Array.isArray(item.content)
    ? failure.contentIndex === undefined ? item.content : [item.content[failure.contentIndex]] : [];
  const ciphertexts = blocks.filter(block => isRecord(block) && block.type === "encrypted_content")
    .map(block => block.encrypted_content).filter((value): value is string => typeof value === "string");
  if (failure.contentIndex === undefined && typeof item.encrypted_content === "string") ciphertexts.push(item.encrypted_content);
  if (failure.encryptedContentHash) {
    return ciphertexts.some(value => hashProviderStateBody(Buffer.from(value)) === failure.encryptedContentHash) ? [stable] : null;
  }
  // Resolve coordinates against the sent body before rebuilding from the immutable original.
  return ciphertexts.length ? ciphertexts.map(value => ({ ...stable, encryptedContentHash: hashProviderStateBody(Buffer.from(value)) }))
    : [typeof item.id === "string" ? { ...failure, itemId: item.id, inputIndex: null }
      : { ...stable, inputItemHash: hashProviderStateBody(Buffer.from(serializeRecoveryState(item))) }];
}

function nextStrategyAfterFailure(
  strategy: ProviderStateStrategy,
  genericRecoveryStarted: boolean,
  attempted: Set<ProviderStateStrategy>
): ProviderStateBaseStrategy | null {
  if (!genericRecoveryStarted) {
    return null;
  }
  if (strategy === "original" && !attempted.has("cpa")) {
    return "cpa";
  }
  if (strategy !== "cross_domain" && !attempted.has("cross_domain")) {
    return "cross_domain";
  }
  return null;
}

function nextStrategyAfterDuplicate(
  strategy: ProviderStateStrategy,
  genericRecoveryStarted: boolean,
  attempted: Set<ProviderStateStrategy>
): ProviderStateBaseStrategy | null {
  if (!genericRecoveryStarted) {
    return null;
  }
  if ((strategy === "cpa" || strategy === "error_400") && !attempted.has("cross_domain")) {
    return "cross_domain";
  }
  return null;
}
