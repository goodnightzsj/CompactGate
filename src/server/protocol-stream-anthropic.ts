import { Transform } from "node:stream";
import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { anthropicErrorToOpenAi, anthropicIncompleteDetails, anthropicMessageToResponses, anthropicMessageToResponsesCompaction, encodeCompactGateCompactionSummary, encodeCompactGateState, usageMetricsToResponses, parseToolArguments, serializeAnthropicToolInput, ProtocolConversionError } from "./protocol-conversion.js";
import { isRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import type { UpstreamResponseTransform } from "./upstream-client.js";
import { mergeUsage } from "./usage-merge.js";
import { normalizeUsageRecord } from "./usage-record.js";
import type { TokenUsageMetrics } from "./usage-types.js";
import { StreamBlock, createSseTransform, createSequencedEmitter, bufferedJsonTransform, ensureIdentityEncoding, readIndex, translatedHeaders, headerText } from "./protocol-stream-shared.js";

export function createAnthropicToResponsesStream(): Transform {
  let responseId = `resp_${randomUUID()}`;
  let model: string | null = null;
  let usage: TokenUsageMetrics | null = null;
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
    const event = parseProtocolRecord(data);
    if (!event || typeof event.type !== "string") {
      return;
    }

    if (event.type === "message_start" && isRecord(event.message)) {
      responseId = typeof event.message.id === "string" ? event.message.id : responseId;
      model = typeof event.message.model === "string" ? event.message.model : model;
      if (isRecord(event.message.usage)) usage = mergeUsage(usage, normalizeUsageRecord(event.message.usage));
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
      } else if (block.type === "tool_use") {
        if (typeof block.id !== "string" || typeof block.name !== "string") {
          return failToolInput(transform, "Anthropic tool use must include a string id and name.");
        }
        let input: string;
        try { input = serializeAnthropicToolInput(block.input, 502); }
        catch (error) {
          if (!(error instanceof ProtocolConversionError)) throw error;
          return failToolInput(transform, error.message);
        }
        const state: StreamBlock = {
          itemId: `fc_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          type: "tool_use",
          callId: block.id,
          name: block.name,
          arguments: input === "{}" ? "" : input,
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
      if (!state || state.stopped) {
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
        event.delta.type === "input_json_delta"
      ) {
        if (typeof event.delta.partial_json !== "string") return failToolInput(transform, "Anthropic tool input delta must be text.");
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
      if (!state || state.stopped) {
        return;
      }
      // The later message_delta decides whether a tool's arguments were truncated.
      if (state.type === "tool_use") {
        state.stopped = true;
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
      }
      blocks.delete(event.index);
      return;
    }

    if (event.type === "message_delta") {
      if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") {
        stopReason = event.delta.stop_reason;
      }
      if (isRecord(event.usage)) usage = mergeUsage(usage, normalizeUsageRecord(event.usage));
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
      if (!incomplete && [...blocks.values()].some(state => !state.stopped)) {
        emit(transform, "response.failed", {
          type: "response.failed",
          response: responseEnvelope("failed", {
            error: { message: "Anthropic stream stopped before its content blocks finished.", type: "upstream_stream_incomplete" }
          })
        });
        return;
      }
      const status = incomplete ? "incomplete" : "completed";
      if (!incomplete) {
        try {
          for (const state of blocks.values()) if (state.type === "tool_use") {
            parseToolArguments(state.arguments, 502, "Anthropic tool input was not valid JSON.", "Anthropic tool input was not a JSON object.");
          }
        } catch (error) {
          if (!(error instanceof ProtocolConversionError)) throw error;
          return failToolInput(transform, error.message);
        }
      }
      for (const state of blocks.values()) {
        if (state.type !== "tool_use") continue;
        const item = { id: state.itemId, type: "function_call", status,
          call_id: state.callId, name: state.name, arguments: incomplete ? state.arguments : state.arguments || "{}" };
        outputItems[state.outputIndex] = item;
        if (!incomplete) {
          emit(transform, "response.function_call_arguments.done", {
            type: "response.function_call_arguments.done", item_id: state.itemId,
            output_index: state.outputIndex, arguments: item.arguments
          });
          emit(transform, "response.output_item.done", {
            type: "response.output_item.done", output_index: state.outputIndex, item
          });
        }
      }
      emit(transform, `response.${status}`, {
        type: `response.${status}`,
        response: responseEnvelope(status, incomplete ? { incomplete_details: incomplete } : {})
      });
    }
  }

  function failToolInput(transform: Transform, message: string): void {
    completed = true;
    emit(transform, "response.failed", { type: "response.failed",
      response: responseEnvelope("failed", { error: { type: "upstream_stream_error", message } }) });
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
      usage: usageMetricsToResponses(usage),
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
  let usage: TokenUsageMetrics | null = null;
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
    const event = parseProtocolRecord(data);
    if (!event || typeof event.type !== "string") {
      return;
    }

    if (event.type === "message_start" && isRecord(event.message)) {
      responseId = typeof event.message.id === "string" ? event.message.id : responseId;
      model = typeof event.message.model === "string" ? event.message.model : model;
      if (isRecord(event.message.usage)) usage = mergeUsage(usage, normalizeUsageRecord(event.message.usage));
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
      if (isRecord(event.usage)) usage = mergeUsage(usage, normalizeUsageRecord(event.usage));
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
      usage: usageMetricsToResponses(usage),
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
