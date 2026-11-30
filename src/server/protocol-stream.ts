import { Duplex, Transform, type TransformCallback } from "node:stream";
import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { contentDecoder } from "./content-coding.js";
import {
  anthropicErrorToOpenAi,
  anthropicIncompleteDetails,
  anthropicMessageToResponses,
  anthropicMessageToResponsesCompaction,
  anthropicUsageToResponses,
  chatCompletionToAnthropic,
  chatCompletionToResponses,
  chatCompletionToResponsesCompaction,
  chatUsageToResponses,
  encodeCompactGateCompactionSummary,
  encodeCompactGateState,
  openAiErrorToAnthropic,
  openAiMessageFailure,
  openAiInputTokensToAnthropic,
  openAiReasoningToAnthropic,
  openAiResponseToAnthropic,
  openAiStopReason,
  openAiUsageToAnthropic,
  ProtocolConversionError
} from "./protocol-conversion.js";
import { isRecord, parseJsonRecord } from "./http-utils.js";
import type { UpstreamResponseTransform } from "./upstream-client.js";
import { DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES, MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES, UpstreamResponseLimitError } from "./upstream-response-buffer.js";
import { createSseFrameDecoder, SSE_LINE_ENDING } from "./sse-frames.js";
import { mergeUsage } from "./usage-merge.js";
import { normalizeUsageRecord } from "./usage-record.js";
import { responseFailureSummary } from "./usage-error.js";
import type { TokenUsageMetrics } from "./usage-types.js";

interface StreamBlock {
  itemId: string;
  outputIndex: number;
  type: "text" | "thinking" | "redacted_thinking" | "tool_use";
  callId?: string;
  name?: string;
  arguments: string;
  text: string;
  signature: string;
}

interface AnthropicStreamBlock {
  blockIndex: number;
  outputIndex: number;
  contentIndex: number;
  type: "text" | "tool_use" | "reasoning";
  started: boolean;
  stopped: boolean;
  text: string;
  arguments: string;
  encryptedContent?: string;
  callId?: string;
  name?: string;
  customTool?: boolean;
  inputEmitted?: boolean;
  emittedArgumentsLength?: number;
  refusal?: boolean;
  summaryParts?: Map<number, { text: string; sent: number; done: boolean }>;
  summaryCursor?: number;
}

interface ChatStreamToolCall {
  outputIndex: number;
  itemId: string;
  callId: string;
  name: string;
  arguments: string;
  emittedArgumentsLength: number;
  started: boolean;
  done: boolean;
}

function mergeAnthropicStreamUsage(previous: Record<string, number>, value: unknown): void {
  if (!isRecord(value)) return;
  // Merge cumulative fields before conversion; omitted cache counts must not become zero.
  const merged = mergeUsage(normalizeUsageRecord(previous), normalizeUsageRecord(value));
  for (const [key, count] of Object.entries({
    input_tokens: merged.inputTokens, output_tokens: merged.outputTokens,
    cache_read_input_tokens: merged.cacheReadInputTokens, cache_creation_input_tokens: merged.cacheCreationInputTokens,
    reasoning_tokens: merged.reasoningTokens
  })) {
    if (count !== null) previous[key] = count;
  }
}

export function createAnthropicToResponsesStream(): Transform {
  let responseId = `resp_${randomUUID()}`;
  let model: string | null = null;
  const usage: Record<string, number> = {};
  let nextOutputIndex = 0;
  let completed = false;
  let stopReason: string | null = null;
  const emit = createSequencedEmitter();
  const blocks = new Map<number, StreamBlock>();
  const outputItems: unknown[] = [];

  return createSseTransform({
    onData: convertFrame,
    onFlush(transform) {
      if (!completed) {
        emit(transform, "response.failed", {
          type: "response.failed",
          response: responseEnvelope("failed", {
            error: { message: "Anthropic stream closed before message_stop.", type: "upstream_stream_incomplete" }
          })
        });
      }
    }
  });

  function convertFrame(data: string, transform: Transform): void {
    if (completed) return;
    const event = readSseEventRecord(data);
    if (!event || typeof event.type !== "string") {
      return;
    }

    if (event.type === "message_start" && isRecord(event.message)) {
      responseId = typeof event.message.id === "string" ? event.message.id : responseId;
      model = typeof event.message.model === "string" ? event.message.model : model;
      mergeAnthropicStreamUsage(usage, event.message.usage);
      emit(transform, "response.created", {
        type: "response.created",
        response: responseEnvelope("in_progress")
      });
      return;
    }

    if (event.type === "content_block_start" && typeof event.index === "number" && isRecord(event.content_block)) {
      const block = event.content_block;
      if (block.type === "text") {
        const state: StreamBlock = {
          itemId: `msg_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          type: "text",
          arguments: "",
          text: typeof block.text === "string" ? block.text : "",
          signature: ""
        };
        blocks.set(event.index, state);
        emit(transform, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: state.outputIndex,
          item: {
            id: state.itemId,
            type: "message",
            role: "assistant",
            status: "in_progress",
            content: [{ type: "output_text", text: state.text, annotations: [] }]
          }
        });
        emit(transform, "response.content_part.added", {
          type: "response.content_part.added",
          item_id: state.itemId,
          output_index: state.outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] }
        });
        if (state.text) {
          emit(transform, "response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: state.itemId,
            output_index: state.outputIndex,
            content_index: 0,
            delta: state.text
          });
        }
      } else if (block.type === "thinking") {
        const state: StreamBlock = {
          itemId: `rs_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          type: "thinking",
          arguments: "",
          text: "",
          signature: typeof block.signature === "string" ? block.signature : ""
        };
        blocks.set(event.index, state);
        emit(transform, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: state.outputIndex,
          item: { id: state.itemId, type: "reasoning", summary: [] }
        });
        emit(transform, "response.reasoning_summary_part.added", {
          type: "response.reasoning_summary_part.added",
          item_id: state.itemId,
          output_index: state.outputIndex,
          summary_index: 0,
          part: { type: "summary_text", text: "" }
        });
        if (typeof block.thinking === "string" && block.thinking) emitThinking(transform, state, block.thinking);
      } else if (block.type === "redacted_thinking" && typeof block.data === "string") {
        // No summary to stream — the payload is opaque and arrives whole on the
        // start event. It still needs an output item, because Anthropic expects the
        // data back verbatim next turn; the non-streaming leg has always carried it
        // and dropping it here left the streamed thinking chain incomplete.
        const state: StreamBlock = {
          itemId: `rs_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          type: "redacted_thinking",
          arguments: "",
          text: block.data,
          signature: ""
        };
        blocks.set(event.index, state);
        emit(transform, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: state.outputIndex,
          item: { id: state.itemId, type: "reasoning", summary: [] }
        });
      } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        const state: StreamBlock = {
          itemId: `fc_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          type: "tool_use",
          callId: block.id,
          name: block.name,
          arguments: isRecord(block.input) && Object.keys(block.input).length > 0
            ? JSON.stringify(block.input)
            : "",
          text: "",
          signature: ""
        };
        blocks.set(event.index, state);
        emit(transform, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: state.outputIndex,
          item: {
            id: state.itemId,
            type: "function_call",
            status: "in_progress",
            call_id: state.callId,
            name: state.name,
            arguments: ""
          }
        });
      }
      return;
    }

    if (event.type === "content_block_delta" && typeof event.index === "number" && isRecord(event.delta)) {
      const state = blocks.get(event.index);
      if (!state) {
        return;
      }
      if (state.type === "text" && event.delta.type === "text_delta" && typeof event.delta.text === "string") {
        state.text += event.delta.text;
        emit(transform, "response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: state.itemId,
          output_index: state.outputIndex,
          content_index: 0,
          delta: event.delta.text
        });
      } else if (
        state.type === "thinking" &&
        event.delta.type === "thinking_delta" &&
        typeof event.delta.thinking === "string"
      ) {
        emitThinking(transform, state, event.delta.thinking);
      } else if (
        state.type === "thinking" &&
        event.delta.type === "signature_delta" &&
        typeof event.delta.signature === "string"
      ) {
        state.signature += event.delta.signature;
      } else if (
        state.type === "tool_use" &&
        event.delta.type === "input_json_delta" &&
        typeof event.delta.partial_json === "string"
      ) {
        state.arguments += event.delta.partial_json;
        emit(transform, "response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: state.itemId,
          output_index: state.outputIndex,
          delta: event.delta.partial_json
        });
      }
      return;
    }

    if (event.type === "content_block_stop" && typeof event.index === "number") {
      const state = blocks.get(event.index);
      if (!state) {
        return;
      }
      if (state.type === "text") {
        emit(transform, "response.output_text.done", {
          type: "response.output_text.done",
          item_id: state.itemId,
          output_index: state.outputIndex,
          content_index: 0,
          text: state.text
        });
        const item = {
          id: state.itemId,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: state.text, annotations: [] }]
        };
        outputItems[state.outputIndex] = item;
        emit(transform, "response.content_part.done", {
          type: "response.content_part.done",
          item_id: state.itemId,
          output_index: state.outputIndex,
          content_index: 0,
          part: { type: "output_text", text: state.text, annotations: [] }
        });
        emit(transform, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: state.outputIndex,
          item
        });
      } else if (state.type === "thinking") {
        const item = {
          id: state.itemId,
          type: "reasoning",
          summary: state.text ? [{ type: "summary_text", text: state.text }] : [],
          encrypted_content: encodeCompactGateState({
            kind: "anthropic_thinking",
            thinking: state.text,
            signature: state.signature
          })
        };
        outputItems[state.outputIndex] = item;
        emit(transform, "response.reasoning_summary_text.done", {
          type: "response.reasoning_summary_text.done",
          item_id: state.itemId,
          output_index: state.outputIndex,
          summary_index: 0,
          text: state.text
        });
        emit(transform, "response.reasoning_summary_part.done", {
          type: "response.reasoning_summary_part.done",
          item_id: state.itemId,
          output_index: state.outputIndex,
          summary_index: 0,
          part: { type: "summary_text", text: state.text }
        });
        emit(transform, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: state.outputIndex,
          item
        });
      } else if (state.type === "redacted_thinking") {
        const item = {
          id: state.itemId,
          type: "reasoning",
          summary: [],
          encrypted_content: encodeCompactGateState({
            kind: "anthropic_redacted_thinking",
            data: state.text
          })
        };
        outputItems[state.outputIndex] = item;
        emit(transform, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: state.outputIndex,
          item
        });
      } else {
        const item = {
          id: state.itemId,
          type: "function_call",
          status: "completed",
          call_id: state.callId,
          name: state.name,
          arguments: state.arguments || "{}"
        };
        outputItems[state.outputIndex] = item;
        emit(transform, "response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: state.itemId,
          output_index: state.outputIndex,
          arguments: state.arguments || "{}"
        });
        emit(transform, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: state.outputIndex,
          item
        });
      }
      blocks.delete(event.index);
      return;
    }

    if (event.type === "message_delta") {
      if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") {
        stopReason = event.delta.stop_reason;
      }
      mergeAnthropicStreamUsage(usage, event.usage);
      return;
    }

    if (event.type === "error") {
      completed = true;
      emit(transform, "response.failed", {
        type: "response.failed",
        response: responseEnvelope("failed", anthropicErrorToOpenAi(event, 502))
      });
      return;
    }

    if (event.type === "message_stop") {
      completed = true;
      const incomplete = anthropicIncompleteDetails(stopReason);
      const status = incomplete ? "incomplete" : "completed";
      emit(transform, `response.${status}`, {
        type: `response.${status}`,
        response: responseEnvelope(status, incomplete ? { incomplete_details: incomplete } : {})
      });
    }
  }

  function emitThinking(transform: Transform, state: StreamBlock, delta: string) {
    state.text += delta;
    emit(transform, "response.reasoning_summary_text.delta", { type: "response.reasoning_summary_text.delta",
      item_id: state.itemId, output_index: state.outputIndex, summary_index: 0, delta });
  }

  function responseEnvelope(
    status: "in_progress" | "completed" | "incomplete" | "failed",
    extra = {}
  ): Record<string, unknown> {
    return {
      id: responseId,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status,
      model,
      output: outputItems.filter((item) => item !== undefined),
      usage: anthropicUsageToResponses(usage),
      ...extra
    };
  }
}

export function createAnthropicToResponsesResponseTransform(
  status: number,
  headers: IncomingHttpHeaders
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  const responseHeaders = translatedHeaders(headers);
  const contentType = headerText(headers["content-type"]).toLowerCase();
  if (contentType.includes("text/event-stream")) {
    responseHeaders["content-type"] = "text/event-stream; charset=utf-8";
    return {
      stream: createAnthropicToResponsesStream(),
      responseHeaders,
      streamProtocol: "openai"
    };
  }
  return bufferedJsonTransform(
    status,
    responseHeaders,
    (body) => anthropicMessageToResponses(body, status),
    "openai"
  );
}

export function createAnthropicToResponsesCompactionStream(): Transform {
  let responseId = `resp_${randomUUID()}`;
  let model: string | null = null;
  const usage: Record<string, number> = {};
  const summaries = new Map<number, string>();
  let outputItem: Record<string, unknown> | null = null;
  let completed = false;
  const emit = createSequencedEmitter();

  return createSseTransform({
    onData: convertFrame,
    onFlush(transform) {
      if (!completed) {
        completed = true;
        emit(transform, "response.failed", {
          type: "response.failed",
          response: responseEnvelope("failed", {
            error: {
              message: "Anthropic compaction stream closed before message_stop.",
              type: "upstream_stream_incomplete"
            }
          })
        });
      }
    }
  });

  function convertFrame(data: string, transform: Transform): void {
    if (completed) return;
    const event = readSseEventRecord(data);
    if (!event || typeof event.type !== "string") {
      return;
    }

    if (event.type === "message_start" && isRecord(event.message)) {
      responseId = typeof event.message.id === "string" ? event.message.id : responseId;
      model = typeof event.message.model === "string" ? event.message.model : model;
      mergeAnthropicStreamUsage(usage, event.message.usage);
      emit(transform, "response.created", {
        type: "response.created",
        response: responseEnvelope("in_progress")
      });
      return;
    }

    if (
      event.type === "content_block_start" &&
      isRecord(event.content_block) &&
      event.content_block.type === "compaction"
    ) {
      summaries.set(readIndex(event.index), typeof event.content_block.content === "string" ? event.content_block.content : "");
      return;
    }

    if (
      event.type === "content_block_delta" &&
      isRecord(event.delta) &&
      event.delta.type === "compaction_delta" &&
      typeof event.delta.content === "string" &&
      event.delta.content.length > 0
    ) {
      // Append verbatim: a delta carrying only whitespace still holds a word or
      // paragraph boundary, and trimming it away glues the summary together.
      const index = readIndex(event.index);
      summaries.set(index, (summaries.get(index) ?? "") + event.delta.content);
      return;
    }

    if (event.type === "message_delta") {
      mergeAnthropicStreamUsage(usage, event.usage);
      return;
    }

    if (event.type === "error") {
      completed = true;
      emit(transform, "response.failed", {
        type: "response.failed",
        response: responseEnvelope("failed", anthropicErrorToOpenAi(event, 502))
      });
      return;
    }

    if (event.type !== "message_stop") {
      return;
    }

    completed = true;
    let summary: string | undefined;
    let lastIndex = -1;
    for (const [index, text] of summaries) {
      if (index > lastIndex && text.trim()) { lastIndex = index; summary = text; }
    }
    if (!summary) {
      emit(transform, "response.failed", {
        type: "response.failed",
        response: responseEnvelope("failed", {
          error: {
            message: "Anthropic compaction response did not include a readable compaction block.",
            type: "upstream_compaction_missing"
          }
        })
      });
      return;
    }

    outputItem = {
      type: "compaction",
      encrypted_content: encodeCompactGateCompactionSummary(summary)
    };
    emit(transform, "response.output_item.done", {
      type: "response.output_item.done",
      output_index: 0,
      item: outputItem
    });
    emit(transform, "response.completed", {
      type: "response.completed",
      response: responseEnvelope("completed")
    });
  }

  function responseEnvelope(
    status: "in_progress" | "completed" | "failed",
    extra = {}
  ): Record<string, unknown> {
    return {
      id: responseId,
      object: "response.compaction",
      created_at: Math.floor(Date.now() / 1000),
      status,
      model,
      output: outputItem ? [outputItem] : [],
      usage: anthropicUsageToResponses(usage),
      ...extra
    };
  }
}

export function createAnthropicToResponsesCompactionResponseTransform(
  status: number,
  headers: IncomingHttpHeaders
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  const responseHeaders = translatedHeaders(headers);
  const contentType = headerText(headers["content-type"]).toLowerCase();
  if (contentType.includes("text/event-stream")) {
    responseHeaders["content-type"] = "text/event-stream; charset=utf-8";
    return {
      stream: createAnthropicToResponsesCompactionStream(),
      responseHeaders,
      streamProtocol: "openai"
    };
  }
  return bufferedJsonTransform(
    status,
    responseHeaders,
    (body) => anthropicMessageToResponsesCompaction(body, status),
    "openai"
  );
}

export function createResponsesToAnthropicStream(): Transform {
  const messageId = `msg_${randomUUID()}`;
  let model: string | null = null;
  let sourceUsage: TokenUsageMetrics | null = null;
  let messageStarted = false;
  let completed = false;
  let nextBlockIndex = 0;
  let highestStartedOutputIndex = -1;
  let pendingReasoning: AnthropicStreamBlock | null = null;
  let sawToolUse = false;
  const blocks = new Map<string, AnthropicStreamBlock>();

  return createSseTransform({
    onData: convertFrame,
    onFlush(transform) {
      if (!completed) {
        completed = true;
        emit(transform, "error", {
          type: "error",
          error: {
            type: "api_error",
            message: "OpenAI stream closed before a terminal response event."
          }
        });
      }
    }
  });

  function convertFrame(data: string, transform: Transform): void {
    if (completed || data === "[DONE]") {
      return;
    }
    const event = readSseEventRecord(data);
    if (!event || typeof event.type !== "string") {
      return;
    }

    if (event.type === "response.created" || event.type === "response.in_progress") {
      ensureMessageStart(transform, isRecord(event.response) ? event.response : null);
      return;
    }

    if (event.type === "response.output_item.added" && isRecord(event.item)) {
      const outputIndex = readIndex(event.output_index);
      if (event.item.type === "function_call") {
        ensureToolBlock(transform, outputIndex, event.item);
      } else if (event.item.type === "custom_tool_call") {
        ensureToolBlock(transform, outputIndex, event.item, true);
      } else if (event.item.type === "reasoning") {
        ensureBlock(outputIndex, -1, "reasoning");
      }
      return;
    }

    if ((event.type === "response.content_part.added" || event.type === "response.content_part.done") && isRecord(event.part)) {
      if (event.part.type === "output_text" || event.part.type === "refusal") {
        const block = ensureTextBlock(transform, readIndex(event.output_index), readIndex(event.content_index), event.part.type === "refusal");
        const text = event.part.type === "refusal" ? event.part.refusal : event.part.text;
        if (event.type === "response.content_part.done") finishTextBlock(transform, block, text);
        else if (typeof text === "string" && text) reconcileText(transform, block, text);
      }
      return;
    }

    if ((event.type === "response.output_text.delta" || event.type === "response.refusal.delta") && typeof event.delta === "string") {
      const block = ensureTextBlock(transform, readIndex(event.output_index), readIndex(event.content_index), event.type === "response.refusal.delta");
      emitTextDelta(transform, block, event.delta);
      return;
    }

    if (event.type === "response.output_text.done" || event.type === "response.refusal.done") {
      const block = ensureTextBlock(transform, readIndex(event.output_index), readIndex(event.content_index), event.type === "response.refusal.done");
      const text = event.type === "response.refusal.done" ? event.refusal : event.text;
      finishTextBlock(transform, block, text);
      return;
    }

    if (
      (event.type === "response.reasoning_summary_text.delta" ||
        event.type === "response.reasoning_text.delta" ||
        event.type === "response.reasoning.delta") &&
      typeof event.delta === "string"
    ) {
      summaryPart(transform, readIndex(event.output_index), readIndex(event.summary_index), event.delta, "delta");
      return;
    }

    if (event.type === "response.reasoning_summary_text.done" || event.type === "response.reasoning_summary_part.done" ||
      event.type === "response.reasoning_summary_part.added") {
      const text = isRecord(event.part) ? event.part.text : event.text;
      if (typeof text === "string") summaryPart(transform, readIndex(event.output_index), readIndex(event.summary_index),
        text, event.type.endsWith(".done") ? "done" : "snapshot");
      return;
    }

    if (event.type === "response.function_call_arguments.delta" && typeof event.delta === "string") {
      const block = ensureToolBlock(transform, readIndex(event.output_index), event);
      block.arguments += event.delta;
      emitFunctionArguments(transform, block);
      return;
    }

    if (event.type === "response.function_call_arguments.done") {
      const block = ensureToolBlock(transform, readIndex(event.output_index), event);
      emitFunctionArguments(transform, block, event.arguments);
      stopBlock(transform, block);
      return;
    }

    if (event.type === "response.custom_tool_call_input.delta" && typeof event.delta === "string") {
      // Accumulated but not forwarded: the fragments of a JSON string are not
      // themselves valid JSON, and a custom tool's freeform text has to be
      // wrapped into an object before it can go out as `input_json_delta`. The
      // whole input is emitted once the item closes.
      ensureToolBlock(transform, readIndex(event.output_index), event, true).arguments += event.delta;
      return;
    }

    if (event.type === "response.custom_tool_call_input.done") {
      const block = ensureToolBlock(transform, readIndex(event.output_index), event, true);
      emitCustomToolInput(transform, block, event.input);
      stopBlock(transform, block);
      return;
    }

    if (event.type === "response.output_item.done" && isRecord(event.item)) {
      finishOutputItem(transform, readIndex(event.output_index), event.item);
      return;
    }

    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const response = isRecord(event.response) ? event.response : {};
      const failure = openAiMessageFailure(response, 502);
      if (failure) {
        completed = true;
        emit(transform, "error", failure);
      } else finishMessage(transform, response);
      return;
    }

    if (event.type === "response.failed") {
      completed = true;
      const source = isRecord(event.response) ? event.response : event;
      emit(transform, "error", openAiErrorToAnthropic(source, 502));
      return;
    }

    if (event.type === "error") {
      completed = true;
      emit(transform, "error", openAiErrorToAnthropic(event, 502));
    }
  }

  function ensureMessageStart(transform: Transform, response: Record<string, unknown> | null): void {
    updateResponse(response);
    if (messageStarted) {
      return;
    }
    messageStarted = true;
    const usage = messageUsage();
    usage.output_tokens = 0;
    emit(transform, "message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage
      }
    });
  }

  function updateResponse(response: Record<string, unknown> | null): void {
    if (!response) {
      return;
    }
    if (typeof response.model === "string") {
      model = response.model;
    }
    if (isRecord(response.usage)) {
      // Merge source counters before subtracting caches from the prompt total.
      sourceUsage = mergeUsage(sourceUsage, normalizeUsageRecord(response.usage));
    }
  }

  function messageUsage(): Record<string, unknown> {
    return openAiUsageToAnthropic(sourceUsage && {
      input_tokens: sourceUsage.inputTokens,
      output_tokens: sourceUsage.outputTokens,
      input_tokens_details: {
        cached_tokens: sourceUsage.cachedInputTokens,
        cache_write_tokens: sourceUsage.cacheCreationInputTokens
      },
      output_tokens_details: { reasoning_tokens: sourceUsage.reasoningTokens }
    });
  }

  function ensureBlock(
    outputIndex: number,
    contentIndex: number,
    type: AnthropicStreamBlock["type"]
  ): AnthropicStreamBlock {
    const key = `${outputIndex}:${contentIndex}:${type}`;
    const current = blocks.get(key);
    if (current) {
      return current;
    }
    const block: AnthropicStreamBlock = {
      // Assigned when the block actually starts, not here. Anthropic's `index` is
      // the block's position in the final `message.content` array, and a block
      // that never starts must not consume a position: a reasoning item with no
      // summary and no encrypted_content is dropped by
      // openAiReasoningToAnthropic, so allocating on creation burnt index 0 and
      // the following text block opened at index 1 with nothing at 0. Consumers
      // that assign by index get a hole; push-based accumulators only survive it
      // by ignoring the number.
      blockIndex: -1,
      outputIndex,
      contentIndex,
      type,
      started: false,
      stopped: false,
      text: "",
      arguments: ""
    };
    blocks.set(key, block);
    return block;
  }

  function startBlock(
    transform: Transform,
    block: AnthropicStreamBlock,
    contentBlock: Record<string, unknown>
  ): void {
    block.started = true;
    block.blockIndex = nextBlockIndex++;
    highestStartedOutputIndex = Math.max(highestStartedOutputIndex, block.outputIndex);
    emit(transform, "content_block_start", {
      type: "content_block_start",
      index: block.blockIndex,
      content_block: contentBlock
    });
  }

  function ensureTextBlock(transform: Transform, outputIndex: number, contentIndex: number, refusal = false): AnthropicStreamBlock {
    const block = ensureBlock(outputIndex, contentIndex, "text");
    if (refusal) block.refusal = true;
    ensureMessageStart(transform, null);
    if (!block.started) {
      startBlock(transform, block, { type: "text", text: "" });
    }
    return block;
  }

  function emitTextDelta(transform: Transform, block: AnthropicStreamBlock, text: string): void {
    if (!text) return;
    if (block.stopped) return failText(transform);
    block.text += text;
    emit(transform, "content_block_delta", {
      type: "content_block_delta",
      index: block.blockIndex,
      delta: { type: "text_delta", text }
    });
  }

  function failText(transform: Transform): void {
    completed = true;
    emit(transform, "error", { type: "error", error: { type: "api_error",
      message: "OpenAI text cannot be reconciled with the text already delivered." } });
  }

  function reconcileText(transform: Transform, block: AnthropicStreamBlock, snapshot: string): void {
    if (!snapshot.startsWith(block.text)) return failText(transform);
    emitTextDelta(transform, block, snapshot.slice(block.text.length));
  }

  function finishTextBlock(transform: Transform, block: AnthropicStreamBlock, snapshot: unknown): void {
    if (typeof snapshot === "string") reconcileText(transform, block, snapshot);
    if (!completed) stopBlock(transform, block);
  }

  function ensureToolBlock(
    transform: Transform,
    outputIndex: number,
    item: Record<string, unknown>,
    customTool = false
  ): AnthropicStreamBlock {
    const block = ensureBlock(outputIndex, -1, "tool_use");
    if (customTool) {
      block.customTool = true;
    }
    if (typeof item.call_id === "string") {
      block.callId = item.call_id;
    }
    if (typeof item.name === "string") {
      block.name = item.name;
    }
    if (!block.started && block.callId && block.name) {
      ensureMessageStart(transform, null);
      sawToolUse = true;
      startBlock(transform, block, {
        type: "tool_use",
        id: block.callId,
        name: block.name,
        input: {}
      });
      if (!block.customTool) emitFunctionArguments(transform, block);
    }
    return block;
  }

  function emitFunctionArguments(transform: Transform, block: AnthropicStreamBlock, snapshot?: unknown): void {
    if (typeof snapshot === "string" && snapshot.startsWith(block.arguments)) block.arguments = snapshot;
    if (!block.started || block.stopped || block.arguments.length === (block.emittedArgumentsLength ?? 0)) return;
    const partial_json = block.arguments.slice(block.emittedArgumentsLength ?? 0);
    block.emittedArgumentsLength = block.arguments.length;
    emit(transform, "content_block_delta", { type: "content_block_delta", index: block.blockIndex,
      delta: { type: "input_json_delta", partial_json } });
  }

  function emitCustomToolInput(transform: Transform, block: AnthropicStreamBlock, snapshot: unknown): void {
    if (typeof snapshot === "string") block.arguments = snapshot;
    if (!block.started || block.inputEmitted) return;
    block.inputEmitted = true;
    emit(transform, "content_block_delta", {
      type: "content_block_delta",
      index: block.blockIndex,
      delta: {
        type: "input_json_delta",
        // A custom tool carries freeform text where a function carries JSON, and
        // Anthropic's tool_use.input is always an object — so the text goes under
        // a single key, the same shape the request direction produces for the
        // matching input item.
        partial_json: JSON.stringify({ input: block.arguments })
      }
    });
  }

  function ensureReasoningBlock(transform: Transform, outputIndex: number): AnthropicStreamBlock {
    const block = ensureBlock(outputIndex, -1, "reasoning");
    ensureMessageStart(transform, null);
    if (!block.started) {
      startBlock(transform, block, { type: "thinking", thinking: "", signature: "" });
    }
    return block;
  }

  function summaryPart(transform: Transform, outputIndex: number, index: number, value: string,
    kind: "delta" | "snapshot" | "done"): void {
    const block = ensureBlock(outputIndex, -1, "reasoning");
    const parts = block.summaryParts ??= new Map();
    const part = parts.get(index) ?? { text: "", sent: 0, done: false };
    if (kind !== "delta" && !value.startsWith(part.text) ||
      (part.done || block.stopped) && (kind === "delta" ? Boolean(value) : value !== part.text)) return failText(transform);
    part.text = kind === "delta" ? part.text + value : value;
    part.done ||= kind === "done";
    parts.set(index, part);
    // Later parts cannot be sent until the preceding part's final length is known.
    let cursor = block.summaryCursor ?? 0;
    for (let ready = parts.get(cursor); ready; ready = parts.get(++cursor)) {
      const thinking = ready.text.slice(ready.sent);
      if (thinking) {
        ensureReasoningBlock(transform, outputIndex);
        emit(transform, "content_block_delta", { type: "content_block_delta", index: block.blockIndex,
          delta: { type: "thinking_delta", thinking } });
        block.text += thinking;
        ready.sent = ready.text.length;
      }
      if (!ready.done) break;
    }
    block.summaryCursor = cursor;
  }

  function finishOutputItem(
    transform: Transform,
    outputIndex: number,
    item: Record<string, unknown>,
    terminal = false
  ): boolean {
    if (item.type === "message") {
      const content = Array.isArray(item.content) ? item.content : [];
      let hasContent = false;
      for (let contentIndex = 0; contentIndex < content.length; contentIndex += 1) {
        const part = content[contentIndex];
        if (!isRecord(part) || (part.type !== "output_text" && part.type !== "refusal")) {
          continue;
        }
        hasContent = true;
        const block = ensureTextBlock(transform, outputIndex, contentIndex, part.type === "refusal");
        finishTextBlock(transform, block, part.type === "refusal" ? part.refusal : part.text);
        if (completed) break;
      }
      return hasContent;
    }
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      const customTool = item.type === "custom_tool_call";
      const block = ensureToolBlock(transform, outputIndex, item, customTool);
      if (!block.started) {
        throw new ProtocolConversionError("OpenAI tool call stream item was missing call_id or name.", 502);
      }
      // A custom tool names its payload `input`, a function names it `arguments`.
      // Refusing the item instead killed the whole stream, while the request
      // direction has always translated the matching input item.
      if (customTool) emitCustomToolInput(transform, block, item.input);
      else emitFunctionArguments(transform, block, item.arguments);
      stopBlock(transform, block);
      return true;
    }
    if (item.type === "reasoning") {
      const block = ensureBlock(outputIndex, -1, "reasoning");
      const state = item.encrypted_content;
      if (typeof state === "string" && state) {
        if (((block.stopped || block.encryptedContent !== undefined) && state !== block.encryptedContent) ||
          (!block.started && outputIndex < highestStartedOutputIndex)) {
          completed = true;
          emit(transform, "error", { type: "error", error: { type: "api_error",
            message: "OpenAI reasoning state cannot be reconciled with the blocks already delivered." } });
          return false;
        }
        block.encryptedContent = state;
      }
      const summary = item.summary;
      if (Array.isArray(summary)) {
        if (block.summaryParts && [...block.summaryParts.keys()].some(index => index >= summary.length)) {
          failText(transform);
          return false;
        }
        for (const [index, part] of summary.entries()) {
          summaryPart(transform, outputIndex, index, isRecord(part) && typeof part.text === "string" ? part.text : "", "done");
          if (completed) return false;
        }
      } else if (block.summaryParts) {
        for (let i = 0; i < block.summaryParts.size; i++) {
          const part = block.summaryParts.get(i);
          if (!part) { failText(transform); return false; }
          summaryPart(transform, outputIndex, i, part.text, "done");
        }
      }
      if (block.stopped) return block.started;
      if (!terminal && block.text && !block.encryptedContent && block.blockIndex === nextBlockIndex - 1) {
        // A final response can supply opaque state after the public summary is done.
        pendingReasoning = block;
        return true;
      }
      return closeReasoning(transform, block);
    }
    throw new ProtocolConversionError(`Unsupported OpenAI stream output item type: ${String(item.type)}.`, 502);
  }

  function closeReasoning(transform: Transform, block: AnthropicStreamBlock): boolean {
    if (pendingReasoning === block) pendingReasoning = null;
    const anthropic = openAiReasoningToAnthropic({ encrypted_content: block.encryptedContent, summary: [{ text: block.text }] });
    if (!anthropic) return false;
    if (anthropic.type === "redacted_thinking") {
      ensureMessageStart(transform, null);
      startBlock(transform, block, anthropic);
    } else {
      emit(transform, "content_block_delta", { type: "content_block_delta", index: block.blockIndex,
        delta: { type: "signature_delta", signature: anthropic.signature } });
    }
    stopBlock(transform, block);
    return true;
  }

  function stopBlock(transform: Transform, block: AnthropicStreamBlock): void {
    if (!block.started || block.stopped) {
      return;
    }
    block.stopped = true;
    emit(transform, "content_block_stop", {
      type: "content_block_stop",
      index: block.blockIndex
    });
  }

  function finishMessage(transform: Transform, response: Record<string, unknown>): void {
    if (completed) {
      return;
    }
    updateResponse(response);
    ensureMessageStart(transform, response);
    const output = Array.isArray(response.output) ? response.output : [];
    let hasContent = false;
    for (let outputIndex = 0; outputIndex < output.length; outputIndex += 1) {
      if (isRecord(output[outputIndex])) {
        if (finishOutputItem(transform, outputIndex, output[outputIndex], true)) hasContent = true;
        if (completed) return;
      }
    }
    if (!hasContent && typeof response.output_text === "string" && response.output_text) {
      // output_text is the concatenation of text parts in output order, excluding refusals.
      const parts = [...blocks.values()].filter(b => b.type === "text" && !b.refusal)
        .sort((a, b) => a.outputIndex - b.outputIndex || a.contentIndex - b.contentIndex);
      const prefix = parts.slice(0, -1).map(b => b.text).join("");
      if (!response.output_text.startsWith(prefix)) return failText(transform);
      const last = parts.at(-1) ?? ensureTextBlock(transform, -1, 0);
      reconcileText(transform, last, response.output_text.slice(prefix.length));
      if (completed) return;
    }
    for (const block of blocks.values()) {
      if (block.type === "reasoning" && block.summaryParts && !block.stopped) {
        finishOutputItem(transform, block.outputIndex, { type: "reasoning" }, true);
        if (completed) return;
      } else stopBlock(transform, block);
    }
    // Refusal and truncation outrank tools, even when the final output omits them.
    const upstreamStopReason = openAiStopReason(response);
    const stopReason = upstreamStopReason === "end_turn" && sawToolUse
      ? "tool_use"
      : upstreamStopReason;
    emit(transform, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: sourceUsage ? messageUsage() : { output_tokens: 0 }
    });
    emit(transform, "message_stop", { type: "message_stop" });
    completed = true;
  }

  function emit(transform: Transform, event: string, payload: unknown): void {
    if (pendingReasoning && event.startsWith("content_block_") && isRecord(payload) && payload.index !== pendingReasoning.blockIndex) {
      // Do not delay or interleave the following text/tool block to wait for state.
      closeReasoning(transform, pendingReasoning);
    }
    transform.push(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  }
}

export function createResponsesToAnthropicResponseTransform(
  status: number,
  headers: IncomingHttpHeaders
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  const responseHeaders = translatedHeaders(headers);
  const contentType = headerText(headers["content-type"]).toLowerCase();
  if (contentType.includes("text/event-stream")) {
    responseHeaders["content-type"] = "text/event-stream; charset=utf-8";
    return {
      stream: createResponsesToAnthropicStream(),
      responseHeaders,
      streamProtocol: "anthropic"
    };
  }
  return bufferedJsonTransform(
    status,
    responseHeaders,
    (body) => openAiResponseToAnthropic(body, status),
    "anthropic"
  );
}

export function createOpenAiInputTokensToAnthropicResponseTransform(
  status: number,
  headers: IncomingHttpHeaders
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  return bufferedJsonTransform(
    status,
    translatedHeaders(headers),
    (body) => openAiInputTokensToAnthropic(body, status),
    "anthropic"
  );
}

export function createChatToResponsesStream(): Transform {
  let responseId = `resp_${randomUUID()}`;
  let model: string | null = null;
  let createdAt = Math.floor(Date.now() / 1000);
  let completed = false;
  let created = false;
  let textStarted = false;
  const messageParts: Array<{ type: "output_text" | "refusal"; text: string }> = [];
  let textItemId: string | null = null;
  let nextOutputIndex = 0;
  let textOutputIndex: number | null = null;
  let finishReason: string | null = null;
  let usage: TokenUsageMetrics | null = null;
  const emit = createSequencedEmitter();
  const toolCalls = new Map<number, ChatStreamToolCall>();
  const toolCallSlotsById = new Map<string, number>();
  const toolCallSlotsByIndex = new Map<number, number>();
  let lastToolCallSlot = 0;

  return createSseTransform({
    onData: convertFrame,
    onFlush(transform) {
      if (!completed) {
        if (finishReason !== null) {
          finish(transform);
        } else {
          fail(transform, "OpenAI Chat stream closed before a finish reason or [DONE] marker.");
        }
      }
    }
  });

  function convertFrame(data: string, transform: Transform): void {
    if (data === "[DONE]") {
      finish(transform);
      return;
    }
    if (completed) return;
    const event = readSseEventRecord(data);
    if (!event) {
      return;
    }
    if (event.error != null) {
      fail(
        transform,
        responseFailureSummary(event) ?? "OpenAI Chat upstream returned a streaming error.",
        isRecord(event.error) ? event.error : null
      );
      return;
    }
    responseId = typeof event.id === "string" ? event.id : responseId;
    model = typeof event.model === "string" ? event.model : model;
    createdAt = nonNegativeStreamInteger(event.created) ?? createdAt;
    ensureCreated(transform);
    if (isRecord(event.usage)) usage = mergeUsage(usage, normalizeUsageRecord(event.usage));

    const choices = Array.isArray(event.choices) ? event.choices : [];
    if (choices.length > 1) {
      throw new ProtocolConversionError("OpenAI Chat streams with multiple choices cannot be translated.", 502);
    }
    const choice = isRecord(choices[0]) ? choices[0] : null;
    if (!choice) {
      return;
    }
    if (nonNegativeStreamInteger(choice.index) !== 0) {
      throw new ProtocolConversionError("Only OpenAI Chat choice index 0 can be translated.", 502);
    }
    if (typeof choice.finish_reason === "string") {
      finishReason = choice.finish_reason;
    }
    const delta = isRecord(choice.delta) ? choice.delta : null;
    if (!delta) {
      return;
    }
    for (const kind of ["output_text", "refusal"] as const) {
      const value = kind === "output_text" ? delta.content : delta.refusal;
      if (typeof value !== "string" || !value) continue;
      const contentIndex = startText(transform, kind);
      messageParts[contentIndex].text += value;
      const eventType = `response.${kind}.delta`;
      emit(transform, eventType, {
        type: eventType,
        // Present on every other emitter in this module and on the real Responses
        // API; a client that keys deltas by item_id saw undefined here.
        item_id: textItemId,
        output_index: textOutputIndex,
        content_index: contentIndex,
        delta: value
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const item of delta.tool_calls) {
        if (!isRecord(item)) {
          throw new ProtocolConversionError("OpenAI Chat stream tool_calls must be objects.", 502);
        }
        const index = toolCallSlot(item);
        lastToolCallSlot = index;
        const call = ensureToolCall(index, item);
        if (item.type !== undefined && item.type !== "function") {
          throw new ProtocolConversionError("Only OpenAI Chat function tool calls can be translated.", 502);
        }
        const fn = isRecord(item.function) ? item.function : null;
        if (typeof fn?.name === "string" && fn.name.length > 0 && call.name !== fn.name) {
          if (call.started) {
            fail(transform, "OpenAI Chat tool name changed after its arguments started.");
            return;
          }
          call.name += fn.name;
        }
        if (typeof fn?.arguments === "string" && fn.arguments.length > 0) {
          call.arguments += fn.arguments;
        }
        // Both target protocols publish the name only once. It may span Chat deltas before the arguments begin.
        if (call.arguments.length > 0) startToolCallIfReady(transform, call);
        if (call.started && call.arguments.length > call.emittedArgumentsLength) {
          const delta = call.arguments.slice(call.emittedArgumentsLength);
          emit(transform, "response.function_call_arguments.delta", {
            type: "response.function_call_arguments.delta",
            output_index: call.outputIndex,
            item_id: call.itemId,
            delta
          });
          call.emittedArgumentsLength = call.arguments.length;
        }
      }
    }
  }

  function ensureCreated(transform: Transform): void {
    if (created) {
      return;
    }
    created = true;
    emit(transform, "response.created", {
      type: "response.created",
      response: responseEnvelope("in_progress", [])
    });
  }

  function startText(transform: Transform, kind: "output_text" | "refusal"): number {
    const existing = messageParts.findIndex(part => part.type === kind);
    if (existing !== -1) return existing;
    if (!textStarted) {
      textStarted = true;
      textOutputIndex = nextOutputIndex++;
      textItemId = `msg_${randomUUID()}`;
      emit(transform, "response.output_item.added", {
        type: "response.output_item.added",
        output_index: textOutputIndex,
        item: { id: textItemId, type: "message", role: "assistant", status: "in_progress", content: [] }
      });
    }
    const contentIndex = messageParts.length;
    messageParts.push({ type: kind, text: "" });
    emit(transform, "response.content_part.added", {
      type: "response.content_part.added",
      item_id: textItemId,
      output_index: textOutputIndex,
      content_index: contentIndex,
      part: kind === "refusal" ? { type: kind, refusal: "" } : { type: kind, text: "", annotations: [] }
    });
    return contentIndex;
  }

  function toolCallSlot(item: Record<string, unknown>): number {
    const callId = typeof item.id === "string" && item.id.length > 0 ? item.id : null;
    const streamIndex = nonNegativeStreamInteger(item.index);
    let slot = callId === null ? undefined : toolCallSlotsById.get(callId);
    const indexedSlot = streamIndex === null ? undefined : toolCallSlotsByIndex.get(streamIndex);
    if (slot === undefined && indexedSlot !== undefined &&
      (callId === null || !toolCalls.get(indexedSlot)?.callId)) slot = indexedSlot;
    slot ??= callId === null && streamIndex === null ? lastToolCallSlot : toolCalls.size;
    if (callId !== null) toolCallSlotsById.set(callId, slot);
    // A late or reused wire index follows the id most recently bound to it.
    if (streamIndex !== null) toolCallSlotsByIndex.set(streamIndex, slot);
    return slot;
  }

  function ensureToolCall(
    index: number,
    item: Record<string, unknown>
  ): ChatStreamToolCall {
    const existing = toolCalls.get(index);
    if (existing) {
      if (typeof item.id === "string" && item.id.length > 0) {
        existing.callId = item.id;
      }
      return existing;
    }
    const call: ChatStreamToolCall = {
      outputIndex: nextOutputIndex++,
      itemId: `fc_${randomUUID()}`,
      callId: typeof item.id === "string" ? item.id : "",
      name: "",
      arguments: "",
      emittedArgumentsLength: 0,
      started: false,
      done: false
    };
    toolCalls.set(index, call);
    return call;
  }

  function startToolCallIfReady(transform: Transform, call: ChatStreamToolCall): void {
    if (call.started || !call.callId || !call.name) {
      return;
    }
    call.started = true;
    emit(transform, "response.output_item.added", {
      type: "response.output_item.added",
      output_index: call.outputIndex,
      item: {
        id: call.itemId,
        type: "function_call",
        status: "in_progress",
        call_id: call.callId,
        name: call.name,
        arguments: ""
      }
    });
  }

  function finish(transform: Transform): void {
    if (completed) {
      return;
    }
    completed = true;
    ensureCreated(transform);
    const output: unknown[] = [];
    if (textStarted && textOutputIndex !== null) {
      const content = messageParts.map((part, contentIndex) => {
        const eventType = `response.${part.type}.done`;
        const value = part.type === "refusal" ? { refusal: part.text } : { text: part.text };
        const completedPart = { type: part.type, ...value, ...(part.type === "output_text" ? { annotations: [] } : {}) };
        emit(transform, eventType, {
          type: eventType,
          item_id: textItemId,
          output_index: textOutputIndex,
          content_index: contentIndex,
          ...value
        });
        emit(transform, "response.content_part.done", {
          type: "response.content_part.done",
          item_id: textItemId,
          output_index: textOutputIndex,
          content_index: contentIndex,
          part: completedPart
        });
        return completedPart;
      });
      const item = {
        id: textItemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content
      };
      emit(transform, "response.output_item.done", {
        type: "response.output_item.done",
        output_index: textOutputIndex,
        item
      });
      output[textOutputIndex] = item;
    }
    for (const call of toolCalls.values()) {
      startToolCallIfReady(transform, call);
      if (!call.started) {
        throw new ProtocolConversionError("OpenAI Chat stream tool call was missing an id or function name.", 502);
      }
      if (!call.done) {
        emit(transform, "response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          output_index: call.outputIndex,
          item_id: call.itemId,
          arguments: call.arguments
        });
        const item = {
          id: call.itemId,
          type: "function_call",
          status: "completed",
          call_id: call.callId,
          name: call.name,
          arguments: call.arguments
        };
        emit(transform, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: call.outputIndex,
          item
        });
        output[call.outputIndex] = item;
        call.done = true;
      }
    }
    const terminalReason = finishReason ?? "stop";
    const incomplete = terminalReason === "length" || terminalReason === "content_filter";
    emit(transform, incomplete ? "response.incomplete" : "response.completed", {
      type: incomplete ? "response.incomplete" : "response.completed",
      response: responseEnvelope(incomplete ? "incomplete" : "completed", output.filter(Boolean), incomplete
        ? { incomplete_details: { reason: terminalReason === "content_filter" ? "content_filter" : "max_output_tokens" } }
        : {})
    });
  }

  function fail(
    transform: Transform,
    message: string,
    source: Record<string, unknown> | null = null
  ): void {
    if (completed) {
      return;
    }
    completed = true;
    ensureCreated(transform);
    emit(transform, "response.failed", {
      type: "response.failed",
      response: {
        ...responseEnvelope("failed", []),
        error: source ?? { type: "upstream_stream_error", message }
      }
    });
  }

  function responseEnvelope(
    status: "in_progress" | "completed" | "incomplete" | "failed",
    output: unknown[],
    extra: Record<string, unknown> = {}
  ): Record<string, unknown> {
    return {
      id: responseId,
      object: "response",
      created_at: createdAt,
      status,
      model,
      output,
      usage: usage ? chatUsageToResponses({
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        total_tokens: usage.totalTokens,
        prompt_tokens_details: { cached_tokens: usage.cachedInputTokens },
        completion_tokens_details: { reasoning_tokens: usage.reasoningTokens }
      }) : null,
      ...extra
    };
  }
}

export function createChatToResponsesResponseTransform(
  status: number,
  headers: IncomingHttpHeaders
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  const responseHeaders = translatedHeaders(headers);
  const contentType = headerText(headers["content-type"]).toLowerCase();
  if (contentType.includes("text/event-stream")) {
    responseHeaders["content-type"] = "text/event-stream; charset=utf-8";
    return {
      stream: createChatToResponsesStream(),
      responseHeaders,
      streamProtocol: "openai"
    };
  }
  return bufferedJsonTransform(
    status,
    responseHeaders,
    (body) => chatCompletionToResponses(body, status),
    "openai"
  );
}

export function createChatToResponsesCompactionResponseTransform(
  status: number,
  headers: IncomingHttpHeaders,
  stream: boolean
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  const responseHeaders = translatedHeaders(headers);
  const streamResponse = stream && status >= 200 && status < 300;
  responseHeaders["content-type"] = streamResponse
    ? "text/event-stream; charset=utf-8"
    : "application/json; charset=utf-8";
  return bufferedJsonTransform(
    status,
    responseHeaders,
    (body) => {
      const compacted = chatCompletionToResponsesCompaction(body, status);
      return streamResponse ? compactionJsonToSse(compacted) : compacted;
    },
    "openai"
  );
}

function compactionJsonToSse(body: Buffer): Buffer {
  const response = parseJsonRecord(body);
  if (!response || !Array.isArray(response.output)) {
    return body;
  }
  const outputItem = response.output[0];
  // Without an item to emit, JSON.stringify drops the key and the frame is a
  // structurally invalid output_item.done. Pass the body through untouched so
  // the caller sees a plain response instead of a fake compaction.
  if (!isRecord(outputItem) || outputItem.type !== "compaction") {
    return body;
  }
  const responseId = typeof response.id === "string" ? response.id : `resp_${randomUUID()}`;
  const created = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item: outputItem },
    { type: "response.completed", response }
  ];
  return Buffer.from(created.map((event) => {
    const payload = { ...event, sequence_number: created.indexOf(event) };
    return `event: ${payload.type}\ndata: ${JSON.stringify({ ...payload, id: responseId })}\n\n`;
  }).join(""));
}

export function createChatToAnthropicResponseTransform(
  status: number,
  headers: IncomingHttpHeaders
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  const responseHeaders = translatedHeaders(headers);
  const contentType = headerText(headers["content-type"]).toLowerCase();
  if (contentType.includes("text/event-stream")) {
    responseHeaders["content-type"] = "text/event-stream; charset=utf-8";
    return {
      stream: composeTransforms(
        createChatToResponsesStream(),
        createResponsesToAnthropicStream()
      ),
      responseHeaders,
      streamProtocol: "anthropic"
    };
  }
  return bufferedJsonTransform(
    status,
    responseHeaders,
    (body) => chatCompletionToAnthropic(body, status),
    "anthropic"
  );
}

/**
 * Terminator repair for an Anthropic upstream that is proxied verbatim.
 *
 * A relay that drops the connection mid-stream leaves the SSE without its
 * `content_block_stop`/`message_delta`/`message_stop`, and Claude Code discards
 * the whole assistant message when the terminator never arrives — the text it
 * already rendered disappears, so a truncated answer reads as no answer at all.
 * Bytes are forwarded unchanged; a text response that loses `message_stop`
 * gets its open blocks closed so the client keeps whatever did arrive. Errors,
 * empty streams and unfinished tool turns must never become successful turns.
 *
 * The repair is deliberately silent: nothing is injected into the text, because
 * an injected notice would become part of the assistant message and be replayed
 * to the model on the next turn. The truncation stays visible through the
 * upstream stream summary, which still reports `upstream_stream_incomplete`.
 */
export function createAnthropicPassthroughResponseTransform(
  _status: number,
  headers: IncomingHttpHeaders
): UpstreamResponseTransform | null {
  const contentType = headerText(headers["content-type"]).toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    // Non-stream bodies have no terminator to repair, so they stay byte-for-byte.
    return null;
  }
  const repair = createAnthropicTerminatorRepairStream();
  const decoding = contentDecoder(headerText(headers["content-encoding"]), repair);
  const responseHeaders = { ...headers };
  delete responseHeaders["content-length"];
  if (decoding) {
    // The appended terminator is plain text and a compressed body cannot be
    // extended by concatenating a second compressed member, so the stream is
    // decompressed here and forwarded uncompressed. The upstream request keeps
    // its original accept-encoding, so only the loopback hop loses compression.
    delete responseHeaders["content-encoding"];
  }
  return decoding ? { stream: decoding.stream, responseHeaders, streamProtocol: "anthropic", cancelAfterTerminal: decoding.cancel }
    : { stream: repair, responseHeaders, streamProtocol: "anthropic" };
}

const MAX_REPAIR_OPEN_BLOCKS = 1024;

function createAnthropicTerminatorRepairStream(): Transform {
  const openBlocks = new Set<number>();
  const toolInputs = new Map<number, { json: string; bytes: number }>();
  let bufferedToolBytes = 0;
  let repairable = true;
  let sawMessageStart = false;
  let sawError = false;
  let sawTool = false;
  let sawText = false;
  let stopReason: string | null = null;
  let sawMessageStop = false;
  let sawMessageDelta = false;
  let usage: Record<string, unknown> | null = null;

  function giveUpRepair(): void {
    repairable = false;
    openBlocks.clear();
    toolInputs.clear();
  }

  const observeFrame = (frame: string): void => {
    const data = frame
      .split(SSE_LINE_ENDING)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) {
      return;
    }
    const event = readSseEventRecord(data);
    if (!event || typeof event.type !== "string") {
      return;
    }
    if (event.type === "error") { sawError = true; return; }
    if (event.type === "message_stop") { sawMessageStop = true; return; }
    if (!repairable || sawMessageStop || sawError) return;
    if (event.type === "content_block_start") {
      // The original bytes still pass through when incomplete or excessive state rules out a synthetic success.
      if (typeof event.index !== "number" || openBlocks.has(event.index) || openBlocks.size >= MAX_REPAIR_OPEN_BLOCKS) return giveUpRepair();
      openBlocks.add(event.index);
      if (isRecord(event.content_block) && event.content_block.type === "text" &&
        typeof event.content_block.text === "string" && event.content_block.text.length > 0) sawText = true;
      if (isRecord(event.content_block) &&
        (event.content_block.type === "tool_use" || event.content_block.type === "server_tool_use")) {
        if (!isRecord(event.content_block.input)) return giveUpRepair();
        toolInputs.set(event.index, { json: "", bytes: 0 });
        sawTool = true;
      }
      return;
    }
    if (event.type === "content_block_delta" && isRecord(event.delta)) {
      if (event.delta.type === "text_delta" && typeof event.delta.text === "string" && event.delta.text.length > 0) sawText = true;
      if (event.delta.type === "input_json_delta") {
        const tool = typeof event.index === "number" ? toolInputs.get(event.index) : undefined;
        const part = event.delta.partial_json;
        if (!tool || typeof part !== "string") return giveUpRepair();
        const bytes = Buffer.byteLength(part);
        bufferedToolBytes += bytes;
        if (bufferedToolBytes > DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES) return giveUpRepair();
        tool.bytes += bytes;
        tool.json += part;
      }
      return;
    }
    if (event.type === "content_block_stop" && typeof event.index === "number") {
      openBlocks.delete(event.index);
      const tool = toolInputs.get(event.index);
      if (tool) {
        if (tool.json && !readSseEventRecord(tool.json)) return giveUpRepair();
        bufferedToolBytes -= tool.bytes;
        toolInputs.delete(event.index);
      }
      return;
    }
    if (event.type === "message_start" && isRecord(event.message)) {
      sawMessageStart = true;
      if (isRecord(event.message.usage)) usage = event.message.usage;
      return;
    }
    if (event.type === "message_delta") {
      sawMessageDelta = true;
      if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") stopReason = event.delta.stop_reason;
      if (isRecord(event.usage)) {
        usage = event.usage;
      }
      return;
    }
  };

  const decoder = createSseFrameDecoder(observeFrame, bytes => {
    if (bytes > MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES) throw new UpstreamResponseLimitError();
  });

  return new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      try {
        decoder.write(chunk);
        callback(null, chunk);
      } catch (error) { callback(error as Error); }
    },
    flush(callback: TransformCallback) {
      let separator: string;
      try { separator = decoder.end(); }
      catch (error) { callback(error as Error); return; }
      if (sawMessageStop || sawError) {
        callback();
        return;
      }
      if (!repairable || !sawMessageStart || toolInputs.size > 0 || (stopReason === "tool_use" && !sawTool) ||
        (!stopReason && (sawTool || !sawText))) {
        callback(null, separator + sseFrame("error", { type: "error", error: {
          type: "api_error", message: "Upstream stream ended before a complete message or tool turn."
        } }));
        return;
      }
      let repaired = separator;
      for (const index of [...openBlocks].sort((left, right) => left - right)) {
        repaired += sseFrame("content_block_stop", { type: "content_block_stop", index });
      }
      if (!sawMessageDelta) {
        repaired += sseFrame("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          ...(usage ? { usage } : {})
        });
      }
      repaired += sseFrame("message_stop", { type: "message_stop" });
      callback(null, repaired);
    }
  });
}

function sseFrame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Parses one SSE `data:` payload as a JSON object. A frame that is not valid
 * JSON is skipped rather than thrown: `JSON.parse` inside a converter rejects
 * the Transform, which destroys the whole stream, so one junk or truncated frame
 * used to cost the client the entire response instead of that one event.
 */
function readSseEventRecord(data: string): Record<string, unknown> | null {
  try {
    const event = JSON.parse(data) as unknown;
    return isRecord(event) ? event : null;
  } catch {
    return null;
  }
}

/**
 * Shared SSE reframing shell: decodes chunks, splits on blank-line frame
 * boundaries, joins each frame's `data:` lines, and hands non-empty payloads to
 * `onData`. `onFlush` runs after the final frame so converters can emit their
 * own stream-closed-early terminal event.
 */
function createSseTransform(options: {
  onData: (data: string, transform: Transform) => void;
  onFlush: (transform: Transform) => void;
}): Transform {
  let inputBytes = 0;

  const convertFrame = (frame: string, transform: Transform): void => {
    const data = frame
      .split(SSE_LINE_ENDING)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) {
      return;
    }
    options.onData(data, transform);
  };

  const decoder = createSseFrameDecoder(frame => convertFrame(frame, stream));
  const stream = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      inputBytes += chunk.byteLength;
      if (inputBytes > MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES) { callback(new UpstreamResponseLimitError()); return; }
      try {
        decoder.write(chunk);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback: TransformCallback) {
      try {
        decoder.end();
        options.onFlush(this);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    }
  });
  return stream;
}

/** Responses-protocol emitter: stamps a monotonic `sequence_number` per event. */
function createSequencedEmitter(): (transform: Transform, event: string, payload: unknown) => void {
  let sequenceNumber = 0;
  return (transform, event, payload) => {
    const body = isRecord(payload) ? { ...payload, sequence_number: sequenceNumber++ } : payload;
    transform.push(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`);
  };
}

function bufferedJsonTransform(
  status: number,
  responseHeaders: IncomingHttpHeaders,
  convert: (body: Buffer) => Buffer,
  streamProtocol: "openai" | "anthropic"
): UpstreamResponseTransform {
  const chunks: Buffer[] = [];
  let inputBytes = 0;
  const transform: UpstreamResponseTransform = {
    stream: new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
        inputBytes += chunk.byteLength;
        if (inputBytes > MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES) { callback(new UpstreamResponseLimitError()); return; }
        chunks.push(Buffer.from(chunk));
        callback();
      },
      flush(callback: TransformCallback) {
        const raw = Buffer.concat(chunks);
        try {
          this.push(convert(raw));
        } catch (error) {
          // The status line and headers are already on the wire by the time flush
          // runs, so failing the transform here destroyed the socket with zero
          // bytes written: the client saw a transport error ("fetch failed")
          // instead of the upstream's own message, and the log's error_summary
          // was overwritten with the converter's complaint. Every non-JSON error
          // body on a translated route took this path — an nginx HTML 502, a
          // plain-text gateway message, an empty body with a status code — which
          // is exactly when the operator most needs to see what the upstream said.
          this.push(untranslatableUpstreamBody(status, raw, responseHeaders, streamProtocol, error));
          // Reported out of band so the request is still recorded as a failure. A
          // 2xx whose body cannot be translated has nothing else marking it, and
          // failover reads a success as "this profile is healthy".
          transform.translationError = error instanceof Error
            ? `[compactgate] ${error.message}`
            : "[compactgate] Upstream response could not be translated.";
        }
        callback();
      }
    }),
    responseHeaders,
    streamProtocol
  };
  return transform;
}

/**
 * A last-resort body in the protocol the client is expecting, carrying whatever
 * the upstream actually sent. Framed as SSE when the response already announced
 * a stream, because a bare JSON object mid-stream is no more parseable to the
 * client than a dropped socket.
 */
function untranslatableUpstreamBody(
  status: number,
  raw: Buffer,
  responseHeaders: IncomingHttpHeaders,
  streamProtocol: "openai" | "anthropic",
  error: unknown
): Buffer {
  const detail = raw.toString("utf8").trim().replace(/\s+/g, " ").slice(0, 600);
  const reason = error instanceof Error ? error.message : "Upstream response could not be translated.";
  const message = `[compactgate] ${reason} Upstream returned HTTP ${status}${detail ? `: ${detail}` : " with an empty body"}`;
  const payload = streamProtocol === "anthropic"
    ? { type: "error", error: { type: "api_error", message } }
    : { error: { message, type: "upstream_error", code: null } };
  return headerText(responseHeaders["content-type"]).toLowerCase().includes("text/event-stream")
    ? Buffer.from(`event: error\ndata: ${JSON.stringify(payload)}\n\n`)
    : Buffer.from(JSON.stringify(payload));
}

function composeTransforms(first: Transform, second: Transform): Duplex {
  first.pipe(second);
  return Duplex.from({ writable: first, readable: second });
}

function ensureIdentityEncoding(headers: IncomingHttpHeaders): void {
  const contentEncoding = headerText(headers["content-encoding"]).trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    throw new Error(`Translated upstream returned unsupported content-encoding: ${contentEncoding}.`);
  }
}

function readIndex(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : 0;
}

function nonNegativeStreamInteger(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : null;
}

function translatedHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const next = { ...headers };
  delete next["content-length"];
  delete next["content-encoding"];
  delete next.etag;
  next["content-type"] = "application/json; charset=utf-8";
  return next;
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(",") : value ?? "";
}
