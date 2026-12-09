import type { IncomingHttpHeaders } from "node:http";
import { decimalKey } from "../shared/json-number-tokens.js";
import { isRecord, readTrimmedString } from "../shared/records.js";
import type { UpstreamProtocol } from "../shared/types.js";
import { parseJsonRecord } from "./http-utils.js";
import { parseProtocolRecord, sameToolInput } from "./protocol-json.js";
import { decodeResponseText } from "./usage-utils.js";
import { synthesizeAssistantMessage } from "./compaction-bridge.js";
import type { BufferedUpstreamResult } from "./upstream-client.js";
import { recoveryHash, type ProviderStateRecoveryStore } from "./provider-state-recovery-store.js";
import { hasEncryptedProviderState, hasStoredProviderStateReferences, lowerFidelity, stripCompactionItemIds, serializeRecoveryState, ProviderStateRecoveryUnavailableError, type ProviderStateFidelity } from "./provider-state-portability.js";
import { sseDataFrames } from "./sse-frames.js";
import { stripResponsesInputItemIds } from "./host-quirks.js";
import { decodeCompactGateState } from "./protocol-conversion.js";
import { explicitSessionKey } from "./primary-failover-context.js";

export function confirmedWindowEvidenceKey(scope: string, body: Buffer, headers: IncomingHttpHeaders): string | null {
  const parsed = parseProtocolRecord(body);
  if (!parsed || parsed.store !== false || !Array.isArray(parsed.input) || hasStoredProviderStateReferences(parsed)) return null;
  const session = explicitSessionKey(parsed, headers);
  const windows = parsed.input.filter(item => isRecord(item) && item.type === "compaction");
  if (!session || windows.length !== 1 || typeof windows[0].encrypted_content !== "string" || !windows[0].encrypted_content) return null;
  // Bind the whole ordered prefix including the seal, but let the next turn append new input.
  try {
    return recoveryHash("confirmed-window-v2", scope, session, checkpointPrefixHash(parsed.input.slice(0, parsed.input.indexOf(windows[0]) + 1), true));
  } catch (error) {
    if (error instanceof ProviderStateRecoveryUnavailableError) return null;
    throw error;
  }
}

export function recoveryPlanKey(scope: string, body: Buffer): string | null {
  const parsed = parseJsonRecord(body);
  const state = Array.isArray(parsed?.input) ? parsed.input.filter(item => isRecord(item) &&
    (hasEncryptedProviderState(item) || ["reasoning", "agent_message", "compaction", "item_reference"].includes(String(item.type)))) : [];
  // An older successful rule may have cleaned other seals after a probe lost its locator.
  try {
    return recoveryHash("seal-target-v3", scope, serializeRecoveryState([state, parsed?.previous_response_id, parsed?.previousResponseId]));
  } catch (error) {
    if (error instanceof ProviderStateRecoveryUnavailableError) return null;
    throw error;
  }
}

export function restoreProviderCheckpoint(
  store: ProviderStateRecoveryStore, conversationHash: string, body: Buffer, retentionHours: number
): { body: Buffer; fidelity: ProviderStateFidelity } | null {
  const parsed = parseProtocolRecord(body);
  if (!parsed || parsed.conversation != null) return null;
  const previous = parsed.previous_response_id ?? parsed.previousResponseId;
  if (typeof previous === "string") {
    if (parsed.previous_response_id != null && parsed.previousResponseId != null && parsed.previous_response_id !== parsed.previousResponseId) return null;
    const checkpoint = store.findCheckpoint(recoveryHash(conversationHash, "response", previous), retentionHours);
    const tail = typeof parsed.input === "string" ? [{ type: "message", role: "user", content: parsed.input }]
      : Array.isArray(parsed.input) ? parsed.input : parsed.input === undefined ? [] : null;
    if (!checkpoint || !tail) return null;
    const restored = { ...parsed };
    delete restored.previous_response_id;
    delete restored.previousResponseId;
    return { body: Buffer.from(serializeRecoveryState({ ...restored,
      input: [...checkpoint.history, ...(Array.isArray(restored.input) ? restored.input : tail)] })), fidelity: checkpoint.fidelity };
  }
  if (!Array.isArray(parsed.input)) return null;
  const inputItems = parsed.input;
  // A checkpoint covers a window, not one replaceable item: retained messages must not be duplicated.
  for (let index = parsed.input.length - 1; index >= 0; index--) {
    const item = parsed.input[index];
    if (!isRecord(item) || item.type !== "compaction" || typeof item.encrypted_content !== "string") continue;
    const state = decodeCompactGateState(item.encrypted_content);
    // Legacy summary text identifies no unique history; its readable fallback remains usable.
    if (state?.kind === "compaction_summary" && !readTrimmedString(state.instance_id)) continue;
    const checkpoint = store.findCheckpoint(recoveryHash(conversationHash, item.encrypted_content), retentionHours);
    // An older complete window can still recover the prefix; leave its tail intact.
    if (!checkpoint) continue;
    let tailStart: number;
    if (checkpoint.prefixHash !== null) {
      if (index !== 0) {
        const prefix = inputItems.slice(0, index);
        const prefixHash = checkpointPrefixHash(prefix, checkpoint.prefixHashFormat === "sorted-keys-v1");
        // Only recorded ID removals are equivalent, and references anywhere in the replay forbid them.
        const canReplayWithoutIds = parsed.store === false && !hasStoredProviderStateReferences(parsed);
        if (prefixHash !== checkpoint.prefixHash &&
          !(canReplayWithoutIds && checkpoint.replayPrefixHashes?.includes(prefixHash))) return null;
      }
      if (!sameCompaction(item, checkpoint.window[0])) return null;
      tailStart = index + 1;
    } else {
      // Compare against the same stateless replay cleanup, including reference guards in the tail.
      const normalized = parseProtocolRecord(stripResponsesInputItemIds(Buffer.from(serializeRecoveryState({
        ...parsed, input: [...checkpoint.window, ...inputItems.slice(checkpoint.window.length)]
      }))))?.input;
      if (parsed.input.length < checkpoint.window.length ||
        !checkpoint.window.every((expected, i) => sameWindowItem(inputItems[i], expected) ||
          Array.isArray(normalized) && sameWindowItem(inputItems[i], normalized[i]))) return null;
      tailStart = checkpoint.window.length;
    }
    return { body: Buffer.from(serializeRecoveryState({ ...parsed,
      input: [...checkpoint.history, ...inputItems.slice(tailStart)] })), fidelity: checkpoint.fidelity };
  }
  return null;
}

export function rememberProviderCheckpoint(input: {
  store: ProviderStateRecoveryStore;
  checkpointGeneration: number | null;
  conversationHash: string | null;
  retentionHours: number;
  requestBody: Buffer;
  /** Client-visible history can differ from the successful recovery request. */
  clientRequestBody?: Buffer;
  requestFidelity?: ProviderStateFidelity;
  result: BufferedUpstreamResult;
  mode: "remote_v1" | "remote_v2";
  upstreamProtocol?: UpstreamProtocol;
}): boolean {
  if (input.retentionHours === 0 || !input.conversationHash || input.checkpointGeneration === null ||
    input.checkpointGeneration !== input.store.checkpointGeneration) return false;
  try {
    let result = input.result;
    const translated = input.upstreamProtocol !== undefined && input.upstreamProtocol !== "openai_responses";
    if (translated && !result.clientResponseHeaders) return false;
    const sourceSummary = result.streamSummary;
    if (sourceSummary && (sourceSummary.decodeError || sourceSummary.sawFailedEvent || sourceSummary.sawIncompleteEvent ||
      sourceSummary.oversizedEventCount > 0 || sourceSummary.errorSummary)) return false;
    if (result.clientResponseHeaders) {
      if (!result.clientResponseBody || result.clientResponseBodyTruncated !== false) return false;
      // Adapters own terminal normalization; retain source failure/truncation guards.
      result = { ...result, responseBody: result.clientResponseBody, responseHeaders: result.clientResponseHeaders,
        streamSummary: result.clientStreamSummary ?? null };
    }
    const output = completedResponseOutput(result);
    if (!output) return false;
    // JSON adaptation can hide missing/contradictory SSE items; validate the source window too.
    if (!translated && input.result.clientResponseHeaders && !sameJsonValue(output, completedResponseOutput(input.result, true))) return false;
    let compactionIndex = -1;
    output.forEach((item, index) => { if (isRecord(item) && item.type === "compaction") compactionIndex = index; });
    const compaction = output[compactionIndex];
    const restored = restoreProviderCheckpoint(input.store, input.conversationHash, input.requestBody, input.retentionHours);
    const requestFidelity = lowerFidelity(input.requestFidelity ?? "exact", restored?.fidelity ?? "exact");
    const request = parseProtocolRecord(restored?.body ?? input.requestBody);
    if (!request || hasStoredProviderStateReferences(request)) return false;
    const history = typeof request.input === "string" ? [{ type: "message", role: "user", content: request.input }]
      : Array.isArray(request.input) ? request.input : request.input === undefined ? [] : null;
    if (!history) return false;
    const prefix = input.mode === "remote_v2" && compactionIndex >= 0 ? [...history, ...output.slice(0, compactionIndex)] : history;
    const portable = portableHistory(prefix);
    if (!portable) return false;
    const observedInput = parseProtocolRecord(input.clientRequestBody ?? input.requestBody)?.input;
    const observedHistory = typeof observedInput === "string" ? [{ type: "message", role: "user", content: observedInput }]
      : Array.isArray(observedInput) ? observedInput : [];
    let saved = false;
    if (isRecord(compaction) && typeof compaction.encrypted_content === "string") {
      const observedPrefix = input.mode === "remote_v2" ? [...observedHistory, ...output.slice(0, compactionIndex)] : [];
      saved = input.store.rememberCheckpoint(recoveryHash(input.conversationHash, compaction.encrypted_content), {
        window: input.mode === "remote_v1" ? output : [compaction],
        history: portable.items,
        fidelity: lowerFidelity(requestFidelity, portable.fidelity),
        ...(input.mode === "remote_v2" ? { prefixHashFormat: "sorted-keys-v1", prefixHash: checkpointPrefixHash(observedPrefix, true),
          replayPrefixHashes: replayPrefixHashes(observedPrefix) } : { prefixHash: null })
      }, input.retentionHours);
    }
    if (input.mode === "remote_v2") {
      const responseId = result.streamSummary?.responseId ?? parseJsonRecord(Buffer.from(decodeResponseText(result.responseBody, result.responseHeaders) ?? ""))?.id;
      const completeHistory = portableHistory([...history, ...output.filter(item => !isRecord(item) || item.type !== "compaction")]);
      if (typeof responseId === "string" && completeHistory) saved = input.store.rememberCheckpoint(
        recoveryHash(input.conversationHash, "response", responseId), {
          window: [], history: completeHistory.items, prefixHash: null,
          fidelity: lowerFidelity(requestFidelity, completeHistory.fidelity)
        }, input.retentionHours
      ) || saved;
    }
    return saved;
  } catch (error) {
    return input.store.reportWriteFailure(error);
  }
}

function checkpointPrefixHash(prefix: unknown[], sortKeys: boolean): string {
  const { isRawJSON, rawJSON } = JSON as JSON & {
    isRawJSON: (value: unknown) => value is { rawJSON: string };
    rawJSON: (source: string) => unknown;
  };
  return recoveryHash(serializeRecoveryState(prefix, (_key, value: unknown) => {
    if (isRawJSON(value)) {
      const key = decimalKey(value.rawJSON);
      const number = Number(value.rawJSON);
      // Keep existing finite-number hashes when decimal serialization is lossless.
      return Number.isFinite(number) && decimalKey(String(number)) === key ? number : rawJSON(key);
    }
    return sortKeys && isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
  }));
}

function replayPrefixHashes(prefix: unknown[]): string[] {
  const body = Buffer.from(serializeRecoveryState({ store: false, input: prefix }));
  const hostCleaned = stripResponsesInputItemIds(body);
  const variants = [hostCleaned, stripCompactionItemIds(body).body, stripCompactionItemIds(hostCleaned).body];
  return [...new Set(variants.filter(variant => !variant.equals(body))
    .map(variant => checkpointPrefixHash(parseProtocolRecord(variant)!.input as unknown[], true)))];
}

export function completedResponseOutput(result: BufferedUpstreamResult, allowDoneEvent = false): unknown[] | null {
  if (result.status < 200 || result.status >= 300 || result.errorSummary || result.responseBodyTruncated ||
    result.clientDisconnectPhase === "before_terminal") return null;
  const text = decodeResponseText(result.responseBody, result.responseHeaders);
  if (text === null) return null;
  if (!String(result.responseHeaders["content-type"]).toLowerCase().includes("text/event-stream")) {
    const parsed = parseProtocolRecord(Buffer.from(text));
    return parsed && !parsed.error && (parsed.status == null || parsed.status === "completed") && Array.isArray(parsed.output) ? parsed.output : null;
  }
  if (!result.streamSummary || !result.streamSummary.sawCompletedEvent && !allowDoneEvent || result.streamSummary.decodeError ||
    result.streamSummary.sawFailedEvent || result.streamSummary.sawIncompleteEvent || result.streamSummary.oversizedEventCount > 0) return null;
  const items = new Map<number, unknown>();
  const added = new Set<number>();
  let completed = false;
  let completedOutput: unknown[] | null = null;
  let responseId = result.streamSummary.responseId ?? null;
  let emptyCodexOutput = false;
  for (const data of sseDataFrames(text)) {
    const event = parseProtocolRecord(Buffer.from(data));
    if (!event) return null;
    const eventResponseId = isRecord(event.response) ? readTrimmedString(event.response.id) : null;
    if (eventResponseId) {
      if (responseId && eventResponseId !== responseId) return null;
      responseId = eventResponseId;
    }
    if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") return null;
    if (event.type === "response.output_item.added") {
      if (!Number.isSafeInteger(event.output_index) || Number(event.output_index) < 0) return null;
      added.add(Number(event.output_index));
    }
    if (event.type === "response.output_item.done") {
      if (!Number.isSafeInteger(event.output_index) || Number(event.output_index) < 0 || !isRecord(event.item)) return null;
      const index = Number(event.output_index);
      if (items.has(index) && !sameJsonValue(items.get(index), event.item)) return null;
      items.set(index, event.item);
    }
    if (event.type === "response.completed" || allowDoneEvent && event.type === "response.done") {
      if (isRecord(event.response) && (event.response.error != null ||
        event.response.status != null && event.response.status !== "completed")) return null;
      completed = true;
      if (isRecord(event.response) && Array.isArray(event.response.output)) {
        const output = event.response.output;
        if (allowDoneEvent && output.length === 0) emptyCodexOutput = true;
        else {
          if (completedOutput && !sameJsonValue(completedOutput, output)) return null;
          completedOutput = output;
        }
      }
    }
  }
  // Codex may leave terminal output empty and provide the full items in done events.
  if (emptyCodexOutput) {
    if (completedOutput && items.size !== completedOutput.length) return null;
    if (!completedOutput && items.size === 0) completedOutput = [];
  }
  if (completedOutput) {
    const output = completedOutput;
    return [...added].every(index => index < output.length) && [...items].every(([index, item]) => sameJsonValue(output[index], item)) ? output : null;
  }
  const ordered = [...items.entries()].sort(([left], [right]) => left - right);
  return completed && ordered.length > 0 && [...added].every(index => items.has(index)) && ordered.every(([index], i) => index === i)
    ? ordered.map(([, item]) => item) : null;
}

function portableHistory(history: unknown[]): { items: unknown[]; fidelity: ProviderStateFidelity } | null {
  const items: unknown[] = [];
  let fidelity: ProviderStateFidelity = "exact";
  for (const original of history) {
    if (!isRecord(original)) return null;
    if (original.type === "compaction_trigger") continue;
    if (original.type === "reasoning") { fidelity = "degraded"; continue; }
    if (original.type === "compaction") {
      const summary = typeof original.encrypted_content === "string" ? synthesizeAssistantMessage(original.encrypted_content) : null;
      if (!summary) return null;
      items.push(summary);
      if (fidelity === "exact") fidelity = "summary";
      continue;
    }
    if (original.type === "item_reference" || original.type === undefined && typeof original.id === "string") return null;
    const item = { ...original };
    if (item.type === "agent_message" && Array.isArray(item.content)) {
      const content = item.content.filter(block => !isRecord(block) || block.type !== "encrypted_content");
      if (content.length !== item.content.length) {
        if (!content.some(block => isRecord(block) && block.type === "input_text" && typeof block.text === "string" && block.text.trim())) return null;
        item.content = content;
        fidelity = "degraded";
      }
    }
    if (Object.hasOwn(item, "encrypted_content")) return null;
    if (["message", "function_call", "custom_tool_call"].includes(String(item.type))) delete item.id;
    for (const key of Object.keys(item)) if (key === "_passthrough" || key.startsWith("internal_")) delete item[key];
    items.push(item);
  }
  return { items, fidelity };
}

function sameCompaction(left: unknown, right: unknown): boolean {
  return isRecord(left) && isRecord(right) && left.type === "compaction" && right.type === "compaction" && left.encrypted_content === right.encrypted_content;
}

function sameWindowItem(left: unknown, right: unknown): boolean {
  return isRecord(right) && right.type === "compaction" ? sameCompaction(left, right) : sameJsonValue(left, right);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  try {
    return sameToolInput(serializeRecoveryState(left) ?? "", serializeRecoveryState(right) ?? "");
  } catch (error) {
    if (error instanceof ProviderStateRecoveryUnavailableError) return false;
    throw error;
  }
}
