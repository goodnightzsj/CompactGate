import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { UpstreamProtocol } from "../shared/types.js";
import { isRecord } from "../shared/records.js";
import { parseJsonRecord } from "./http-utils.js";
import { parseProtocolJson } from "./protocol-json.js";
import {
  anthropicMessageToResponses, chatCompletionToAnthropic, chatCompletionToResponses,
  openAiResponseToAnthropic, openAiUsageToAnthropic, parseToolArguments, serializeAnthropicToolInput, ProtocolConversionError
} from "./protocol-conversion.js";
import { completedResponseOutput } from "./provider-state-checkpoints.js";
import { sseDataFrames } from "./sse-frames.js";
import type { BufferedUpstreamResult } from "./upstream-client.js";
import { MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES } from "./upstream-response-buffer.js";
import { decodeResponseText } from "./usage-utils.js";
import {
  ADDITIVE_INPUT_CACHE_FIELDS, ADDITIVE_OUTPUT_CACHE_FIELDS, CACHED_INPUT_FIELDS, CACHED_INPUT_DETAILS,
  CACHED_OUTPUT_FIELDS, CACHED_OUTPUT_DETAILS, REASONING_FIELDS, REASONING_DETAILS,
  CACHE_CREATION_5M_DETAILS, CACHE_CREATION_1H_DETAILS, CANDIDATE_OUTPUT_FIELDS,
  findUsageRecord, normalizeUsageRecord
} from "./usage-record.js";
import { mergeUsage } from "./usage-merge.js";
import { cacheCreationBreakdown, reportedTotal, type TokenUsageMetrics } from "./usage-types.js";

type ClientProtocol = Exclude<UpstreamProtocol, "openai_chat">;
type RecordValue = Record<string, unknown>;

/** A retried response may report usage even though it has no deliverable output. */
export function readRetriedSearchUsage(result: BufferedUpstreamResult): RecordValue {
  if (result.responseBodyTruncated) return {};
  const text = decodeResponseText(result.responseBody, result.responseHeaders);
  if (!text) return {};
  const frames = String(result.responseHeaders["content-type"]).toLowerCase().includes("text/event-stream") ? sseDataFrames(text) : [text];
  let usage: RecordValue = {};
  let metrics: TokenUsageMetrics | null = null;
  for (const frame of frames) {
    const record = findUsageRecord(parseJsonRecord(Buffer.from(frame)));
    if (record) {
      usage = mergeRecords(usage, record);
      metrics = mergeUsage(metrics, normalizeUsageRecord(record));
    }
  }
  return normalizeStreamUsage(usage, metrics);
}

export function readSearchResponse(result: BufferedUpstreamResult, protocol: UpstreamProtocol): RecordValue {
  if (result.status < 200 || result.status >= 300 || result.errorSummary || result.responseBodyTruncated ||
    result.clientDisconnectPhase === "before_terminal") invalid("did not complete successfully");
  const summary = result.streamSummary;
  if (summary && (summary.decodeError || summary.sawFailedEvent || summary.sawIncompleteEvent || summary.oversizedEventCount)) {
    invalid("included a failed, incomplete, or unreadable stream");
  }
  const text = decodeResponseText(result.responseBody, result.responseHeaders);
  if (text === null) invalid("could not be decoded within the response limit");
  let response: RecordValue;
  if (!String(result.responseHeaders["content-type"]).toLowerCase().includes("text/event-stream")) {
    response = jsonRecord(text);
  } else {
    const events = sseDataFrames(text).map(jsonRecord);
    if (protocol === "openai_responses") {
      const output = completedResponseOutput(result);
      if (!output) invalid("did not include consistent completed Responses output");
      response = {};
      let completed = false;
      let usage: TokenUsageMetrics | null = null;
      for (const event of events) {
        const terminal = event.type === "response.completed";
        if (["response.created", "response.in_progress", "response.completed"].includes(String(event.type)) &&
          isRecord(event.response)) {
          const previousUsage = response.usage;
          response = { ...response, ...event.response,
            ...(terminal ? { status: event.response.status ?? "completed" } : {}) };
          // Sparse terminal usage must not erase counters observed earlier in this round.
          if (isRecord(previousUsage) || isRecord(event.response.usage)) response.usage = mergeRecords(
            isRecord(previousUsage) ? previousUsage : {}, isRecord(event.response.usage) ? event.response.usage : {}
          );
          if (isRecord(event.response.usage)) usage = mergeUsage(usage, normalizeUsageRecord(event.response.usage));
        }
        if (terminal) completed = true;
      }
      if (!completed) invalid("closed before the Responses terminal event");
      response.output = output;
      if (isRecord(response.usage)) response.usage = normalizeStreamUsage(response.usage, usage);
    } else if (protocol === "anthropic_messages") response = readAnthropicStream(events);
    else invalid("returned streaming Chat output although the search round requested JSON");
  }
  validateResponse(response, protocol);
  return response;
}

export function encodeSearchResponse(
  response: RecordValue,
  upstreamProtocol: UpstreamProtocol,
  clientProtocol: ClientProtocol,
  stream: boolean,
  roundUsages?: RecordValue[]
): { body: Buffer; headers: IncomingHttpHeaders } {
  validateResponse(response, upstreamProtocol);
  let message = { ...response };
  if (upstreamProtocol !== clientProtocol) {
    const convert = upstreamProtocol === "openai_chat"
      ? (clientProtocol === "openai_responses" ? chatCompletionToResponses : chatCompletionToAnthropic)
      : (clientProtocol === "openai_responses" ? anthropicMessageToResponses : openAiResponseToAnthropic);
    message = jsonRecord(convert(Buffer.from(JSON.stringify(response)), 200).toString("utf8"));
    roundUsages ??= isRecord(response.usage) ? [response.usage] : [];
  }
  if (roundUsages) {
    if (roundUsages.length) message.usage = sumUsage(roundUsages.map(usage => searchRoundUsage(usage, upstreamProtocol, clientProtocol)));
    else delete message.usage;
  }
  const body = Buffer.from(stream ? (clientProtocol === "openai_responses" ? responsesSse(message) : anthropicSse(message)) : JSON.stringify(message));
  if (body.byteLength > MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES) invalid("exceeded the complete-response limit");
  return { body, headers: { "content-type": stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8" } };
}

function validateResponse(response: RecordValue, protocol: UpstreamProtocol): void {
  if (response.error != null || response.type === "error") invalid("returned an error envelope");
  if (protocol === "openai_responses") {
    if (response.status != null && response.status !== "completed") invalid("returned a non-completed Responses result");
    if (!Array.isArray(response.output)) invalid("did not include a Responses output array");
    for (const item of response.output) {
      if (!isRecord(item) || item.status != null && item.status !== "completed") invalid("returned an incomplete output item");
      if (item.type === "message") {
        if (!Array.isArray(item.content)) invalid("returned a message without content");
        for (const part of item.content) {
          if (!isRecord(part) || !(part.type === "output_text" && typeof part.text === "string" ||
            part.type === "refusal" && typeof part.refusal === "string")) invalid("returned unsupported message content");
        }
      } else if (item.type === "reasoning") {
        if (!Array.isArray(item.summary) || item.summary.some(part => !isRecord(part) || part.type !== "summary_text" ||
          typeof part.text !== "string")) invalid("returned invalid reasoning summary");
      } else if (item.type === "function_call" || item.type === "custom_tool_call") {
        if (typeof item.call_id !== "string" || typeof item.name !== "string" ||
          typeof item[item.type === "function_call" ? "arguments" : "input"] !== "string") invalid("returned an invalid client tool call");
        if (item.type === "function_call") parseToolArguments(item.arguments, 502,
          "Search fallback client tool arguments were not valid JSON.", "Search fallback client tool arguments were not a JSON object.");
      } else invalid(`returned unsupported output item ${String(item.type)}`);
    }
  } else if (protocol === "anthropic_messages") {
    if (!Array.isArray(response.content) || !["end_turn", "stop_sequence", "tool_use", "refusal"].includes(String(response.stop_reason))) {
      invalid("did not include a complete Anthropic message");
    }
    for (const block of response.content) validateAnthropicBlock(block);
  } else {
    const choices = response.choices;
    if (!Array.isArray(choices) || choices.length !== 1 || !isRecord(choices[0]) ||
      !["stop", "tool_calls"].includes(String(choices[0].finish_reason)) || !isRecord(choices[0].message) ||
      choices[0].message.role !== "assistant" || choices[0].message.function_call != null) invalid("did not include a complete Chat choice");
    // The existing converter validates content and client tool arguments without dropping unknown blocks.
    chatCompletionToResponses(Buffer.from(JSON.stringify(response)), 200);
  }
}

function validateAnthropicBlock(value: unknown): asserts value is RecordValue {
  if (!isRecord(value)) invalid("returned a non-object content block");
  if (value.type === "text" && typeof value.text === "string" ||
    value.type === "thinking" && typeof value.thinking === "string" && (value.signature == null || typeof value.signature === "string") ||
    value.type === "redacted_thinking" && typeof value.data === "string" ||
    value.type === "tool_use" && typeof value.id === "string" && typeof value.name === "string" && isRecord(value.input)) return;
  invalid(`returned unsupported Anthropic content ${String(value.type)}`);
}

function readAnthropicStream(events: RecordValue[]): RecordValue {
  let message: RecordValue | null = null;
  const blocks: RecordValue[] = [];
  const open = new Set<number>();
  const inputs = new Map<number, string>();
  let stopped = false;
  let stopReason: unknown = null;
  let usage: RecordValue | null = null;
  let metrics: TokenUsageMetrics | null = null;
  for (const event of events) {
    if (event.type === "ping") continue;
    if (stopped) invalid("included data after message_stop");
    if (event.type === "error") invalid("included an Anthropic stream error");
    if (event.type === "message_start") {
      if (message || !isRecord(event.message) || !Array.isArray(event.message.content) || event.message.content.length) {
        invalid("included an invalid message_start");
      }
      message = { ...event.message };
      usage = isRecord(message.usage) ? { ...message.usage } : null;
      if (usage) metrics = mergeUsage(metrics, normalizeUsageRecord(usage));
      continue;
    }
    if (!message) invalid("included content before message_start");
    if (event.type === "message_delta") {
      if (open.size || !isRecord(event.delta)) invalid("included message_delta before content finished");
      if (event.delta.stop_reason != null) {
        if (stopReason != null && stopReason !== event.delta.stop_reason) invalid("included conflicting stop reasons");
        stopReason = event.delta.stop_reason;
      }
      if (event.delta.stop_sequence !== undefined) message.stop_sequence = event.delta.stop_sequence;
      if (isRecord(event.usage)) {
        usage = mergeRecords(usage ?? {}, event.usage);
        metrics = mergeUsage(metrics, normalizeUsageRecord(event.usage));
      }
      continue;
    }
    if (event.type === "message_stop") {
      if (open.size || stopReason == null) invalid("closed before all message content finished");
      stopped = true;
      continue;
    }
    if (stopReason != null) invalid("included content after the stop reason");
    if (!Number.isSafeInteger(event.index) || Number(event.index) < 0) invalid("included an invalid content index");
    const index = Number(event.index);
    if (event.type === "content_block_start") {
      if (index !== blocks.length) invalid("included duplicate or non-sequential content blocks");
      validateAnthropicBlock(event.content_block);
      blocks.push({ ...event.content_block });
      if (event.content_block.type === "tool_use") {
        const input = serializeAnthropicToolInput(event.content_block.input, 502);
        inputs.set(index, input === "{}" ? "" : input);
      }
      open.add(index);
    } else if (event.type === "content_block_delta") {
      const block = blocks[index];
      if (!open.has(index) || !block || !isRecord(event.delta)) invalid("included a delta outside an open block");
      const delta = event.delta;
      if (delta.type === "text_delta" && block.type === "text" && typeof delta.text === "string") {
        block.text = String(block.text) + delta.text;
      } else if (delta.type === "thinking_delta" && block.type === "thinking" && typeof delta.thinking === "string") {
        block.thinking = String(block.thinking) + delta.thinking;
      } else if (delta.type === "signature_delta" && block.type === "thinking" && typeof delta.signature === "string") {
        block.signature = String(block.signature ?? "") + delta.signature;
      } else if (delta.type === "input_json_delta" && block.type === "tool_use" && typeof delta.partial_json === "string") {
        inputs.set(index, (inputs.get(index) ?? "") + delta.partial_json);
      } else if (delta.type === "citations_delta" && block.type === "text" && isRecord(delta.citation)) {
        block.citations = [...(Array.isArray(block.citations) ? block.citations : []), delta.citation];
      } else invalid(`included unsupported content delta ${String(delta.type)}`);
    } else if (event.type === "content_block_stop") {
      if (!open.delete(index)) invalid("closed a content block that was not open");
      const input = inputs.get(index);
      if (input !== undefined) blocks[index].input = parseToolArguments(input, 502,
        "Search fallback returned invalid JSON tool input.", "Search fallback tool input was not a JSON object.");
    } else invalid(`included unsupported Anthropic event ${String(event.type)}`);
  }
  if (!message || !stopped) invalid("closed before message_stop");
  return { ...message, content: blocks, stop_reason: stopReason,
    ...(usage ? { usage: normalizeStreamUsage(usage, metrics) } : {}) };
}

function responsesSse(response: RecordValue): string {
  const frames: string[] = [];
  const emit = (type: string, fields: RecordValue) => frames.push(frame(type, { type, ...fields, sequence_number: frames.length }));
  const output: RecordValue[] = (response.output as RecordValue[]).map(item => ({ ...item, id: typeof item.id === "string" ? item.id : `item_${randomUUID()}` }));
  if (typeof response.output_text === "string" && response.output_text && !output.some(item => item.type === "message" &&
    (item.content as RecordValue[]).some(part => part.type === "output_text" || part.type === "refusal"))) {
    output.push({ id: `msg_${randomUUID()}`, type: "message", status: "completed", role: "assistant",
      content: [{ type: "output_text", text: response.output_text, annotations: [] }] });
  }
  const completed: RecordValue = { ...response, id: typeof response.id === "string" ? response.id : `resp_${randomUUID()}`, output };
  const initial: RecordValue = { ...completed, status: "in_progress", output: [] };
  delete initial.usage;
  emit("response.created", { response: initial });
  emit("response.in_progress", { response: initial });
  output.forEach((item, output_index) => {
    const position = { item_id: item.id, output_index };
    const initialItem: RecordValue = { ...item, status: "in_progress" };
    if (item.type === "message") initialItem.content = [];
    if (item.type === "reasoning") { initialItem.summary = []; delete initialItem.encrypted_content; }
    if (item.type === "function_call") initialItem.arguments = "";
    if (item.type === "custom_tool_call") initialItem.input = "";
    emit("response.output_item.added", { output_index, item: initialItem });
    if (item.type === "message") {
      (item.content as RecordValue[]).forEach((part, content_index) => {
        const key = part.type === "refusal" ? "refusal" : "text";
        const type = part.type === "refusal" ? "refusal" : "output_text";
        const contentPosition = { ...position, content_index };
        emit("response.content_part.added", { ...contentPosition, part: { ...part, [key]: "", ...(key === "text" ? { annotations: [] } : {}) } });
        if (part[key]) emit(`response.${type}.delta`, { ...contentPosition, delta: part[key] });
        if (Array.isArray(part.annotations)) part.annotations.forEach((annotation, annotation_index) =>
          emit("response.output_text.annotation.added", { ...contentPosition, annotation_index, annotation }));
        emit(`response.${type}.done`, { ...contentPosition, [key]: part[key] });
        emit("response.content_part.done", { ...contentPosition, part });
      });
    } else if (item.type === "reasoning") {
      (item.summary as RecordValue[]).forEach((part, summary_index) => {
        const summaryPosition = { ...position, summary_index };
        emit("response.reasoning_summary_part.added", { ...summaryPosition, part: { ...part, text: "" } });
        if (part.text) emit("response.reasoning_summary_text.delta", { ...summaryPosition, delta: part.text });
        emit("response.reasoning_summary_text.done", { ...summaryPosition, text: part.text });
        emit("response.reasoning_summary_part.done", { ...summaryPosition, part });
      });
    } else {
      const custom = item.type === "custom_tool_call";
      const key = custom ? "input" : "arguments";
      const type = custom ? "custom_tool_call_input" : "function_call_arguments";
      if (item[key]) emit(`response.${type}.delta`, { ...position, delta: item[key] });
      emit(`response.${type}.done`, { ...position, [key]: item[key] });
    }
    emit("response.output_item.done", { output_index, item });
  });
  emit(response.status === "incomplete" ? "response.incomplete" : "response.completed", { response: completed });
  return frames.join("");
}

function anthropicSse(message: RecordValue): string {
  const frames = [frame("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null } })];
  const emit = (type: string, fields: RecordValue) => frames.push(frame(type, { type, ...fields }));
  for (const [index, block] of (message.content as RecordValue[]).entries()) {
    const initial = { ...block };
    if (block.type === "text") { initial.text = ""; if (Array.isArray(block.citations)) initial.citations = []; }
    if (block.type === "thinking") { initial.thinking = ""; initial.signature = ""; }
    if (block.type === "tool_use") initial.input = {};
    emit("content_block_start", { index, content_block: initial });
    if (block.type === "text") {
      if (block.text) emit("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
      if (Array.isArray(block.citations)) for (const citation of block.citations) {
        emit("content_block_delta", { index, delta: { type: "citations_delta", citation } });
      }
    } else if (block.type === "thinking") {
      if (block.thinking) emit("content_block_delta", { index, delta: { type: "thinking_delta", thinking: block.thinking } });
      if (typeof block.signature === "string") emit("content_block_delta", { index, delta: { type: "signature_delta", signature: block.signature } });
    } else if (block.type === "tool_use") {
      emit("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    emit("content_block_stop", { index });
  }
  emit("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: message.stop_sequence ?? null },
    ...(isRecord(message.usage) ? { usage: message.usage } : {}) });
  emit("message_stop", {});
  return frames.join("");
}

function jsonRecord(text: string): RecordValue {
  try {
    const value = parseProtocolJson(text);
    if (isRecord(value)) return value;
  } catch { /* Report invalid upstream content through the protocol boundary. */ }
  return invalid("included invalid JSON");
}

function mergeRecords(previous: RecordValue, current: RecordValue): RecordValue {
  return { ...previous, ...Object.fromEntries(Object.entries(current).map(([key, value]) => {
    const before = previous[key];
    // Match the source observer when a relay appends a zero-filled usage frame.
    if (value === 0 && typeof before === "number" && before > 0) return [key, before];
    return [key, isRecord(before) && isRecord(value) ? mergeRecords(before, value) : value];
  })) };
}

function normalizeStreamUsage(source: RecordValue, metrics: TokenUsageMetrics | null): RecordValue {
  if (!metrics) return source;
  // Preserve extensions, but let the shared merger own cache folding and sparse counters.
  const dialect = metrics.additiveCachedInputTokens ? "anthropic_messages" : "openai_responses";
  const usage = searchRoundUsage(source, dialect, dialect, metrics);
  // Reconstruction need not add totals or redundant aliases absent from the source.
  if ((metrics[reportedTotal] === undefined ? metrics.totalTokens : metrics[reportedTotal]) === null) delete usage.total_tokens;
  if (!Object.hasOwn(source, "cached_input_tokens") && metrics.cachedInputTokens ===
      (metrics.cacheReadInputTokens ?? 0) + (metrics.cacheCreationInputTokens ?? 0)) delete usage.cached_input_tokens;
  return usage;
}

function searchRoundUsage(source: RecordValue, protocol: UpstreamProtocol, client: ClientProtocol,
  metrics = normalizeUsageRecord(source)): RecordValue {
  // Relays can change usage dialect between rounds without changing the wire protocol.
  const cacheRead = metrics.additiveCachedInputTokens ? metrics.cacheReadInputTokens : metrics.cachedInputTokens;
  const cacheWrite = metrics.cacheCreationInputTokens;
  const extensions = protocol === client ? { ...source } : {};
  const creation: RecordValue = isRecord(extensions.cache_creation) ? { ...extensions.cache_creation } : {};
  for (const key of ADDITIVE_INPUT_CACHE_FIELDS) delete extensions[key];
  for (const key of [...CACHE_CREATION_5M_DETAILS, ...CACHE_CREATION_1H_DETAILS]) delete creation[key];
  if (client === "anthropic_messages") {
    const buckets = metrics[cacheCreationBreakdown];
    if (buckets?.fiveMinutes != null) creation.ephemeral_5m_input_tokens = buckets.fiveMinutes;
    if (buckets?.oneHour != null) creation.ephemeral_1h_input_tokens = buckets.oneHour;
  }
  if (Object.keys(creation).length) extensions.cache_creation = creation;
  // Known detail fields belong to metrics, including when zero padding was ignored.
  for (const key of [...CACHED_INPUT_FIELDS, ...CACHED_OUTPUT_FIELDS, ...REASONING_FIELDS, ...CANDIDATE_OUTPUT_FIELDS]) delete extensions[key];
  for (const [field, key] of [...CACHED_INPUT_DETAILS, ["input_tokens_details", "cache_write_tokens"],
    ...CACHED_OUTPUT_DETAILS, ...REASONING_DETAILS]) {
    if (isRecord(extensions[field])) {
      extensions[field] = { ...extensions[field] };
      delete (extensions[field] as RecordValue)[key];
    }
  }
  for (const key of ADDITIVE_OUTPUT_CACHE_FIELDS) delete extensions[key];
  const responses: RecordValue = {
    input_tokens: metrics.inputTokens === null ? undefined
      : metrics.inputTokens + (metrics.additiveCachedInputTokens ? metrics.cachedInputTokens ?? 0 : 0),
    output_tokens: metrics.outputTokens === null ? undefined
      : metrics.outputTokens + (metrics.additiveCachedOutputTokens ? metrics.cachedOutputTokens ?? 0 : 0)
  };
  if (cacheRead !== null || cacheWrite !== null) responses.input_tokens_details = {
    ...(client === "openai_responses" && isRecord(extensions.input_tokens_details) ? extensions.input_tokens_details : {}),
    ...(cacheRead !== null ? { cached_tokens: cacheRead } : {}),
    ...(cacheWrite !== null ? { cache_write_tokens: cacheWrite } : {})
  };
  if (metrics.reasoningTokens !== null || metrics.cachedOutputTokens !== null) responses.output_tokens_details = {
    ...(isRecord(extensions.output_tokens_details) ? extensions.output_tokens_details : {}),
    ...(metrics.cachedOutputTokens !== null ? { cached_tokens: metrics.cachedOutputTokens } : {}),
    ...(metrics.reasoningTokens !== null ? { reasoning_tokens: metrics.reasoningTokens } : {})
  };
  const converted = client === "anthropic_messages" ? openAiUsageToAnthropic(responses) : responses;
  const usage = { ...extensions, ...converted };
  // An additive source already reports fresh input even if its cache read/write split is unknown.
  if (client === "anthropic_messages" && metrics.additiveCachedInputTokens) usage.input_tokens = metrics.inputTokens;
  if (client === "anthropic_messages") {
    const aggregate = metrics.additiveCachedInputTokens ? metrics.cachedInputTokens
      : cacheRead !== null && cacheWrite !== null ? cacheRead + cacheWrite : null;
    if (aggregate !== null) usage.cached_input_tokens = aggregate;
  }
  if (client === "anthropic_messages" && (isRecord(extensions.output_tokens_details) || metrics.cachedOutputTokens !== null ||
    isRecord(converted.output_tokens_details))) usage.output_tokens_details = {
    ...(isRecord(extensions.output_tokens_details) ? extensions.output_tokens_details : {}),
    ...(isRecord(converted.output_tokens_details) ? converted.output_tokens_details : {}),
    ...(metrics.cachedOutputTokens !== null ? { cached_tokens: metrics.cachedOutputTokens } : {})
  };
  // Shared converters fill absent counters with zero; retain unknown round totals as unknown.
  if (metrics.inputTokens === null) delete usage.input_tokens;
  if (metrics.outputTokens === null) delete usage.output_tokens;
  const explicitTotal = metrics[reportedTotal] === undefined ? metrics.totalTokens : metrics[reportedTotal];
  if (explicitTotal !== null || metrics.inputTokens !== null && metrics.outputTokens !== null) {
    usage.total_tokens = metrics.totalTokens;
  } else delete usage.total_tokens;
  return usage;
}

function sumUsage(usages: RecordValue[]): RecordValue {
  const sum: RecordValue = Object.create(null);
  for (const key of Object.keys(usages[0] ?? {})) {
    const values = usages.map(usage => Object.hasOwn(usage, key) ? usage[key] : undefined);
    if (values.every((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
      sum[key] = values.reduce((total, value) => total + value, 0);
    } else if (values.every(isRecord)) sum[key] = sumUsage(values);
  }
  return sum;
}

function frame(type: string, value: RecordValue): string {
  return `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
}

function invalid(reason: string): never {
  throw new ProtocolConversionError(`Search fallback upstream ${reason}.`, 502);
}
