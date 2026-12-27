import { Transform } from "node:stream";
import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { contentDecoder } from "./content-coding.js";
import { chatCompletionToAnthropic, chatCompletionToResponses, chatCompletionToResponsesCompaction, usageMetricsToResponses, ProtocolConversionError } from "./protocol-conversion.js";
import { isRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import type { UpstreamResponseTransform } from "./upstream-client.js";
import { mergeUsage } from "./usage-merge.js";
import { normalizeUsageRecord } from "./usage-record.js";
import { responseFailureSummary } from "./usage-error.js";
import type { TokenUsageMetrics } from "./usage-types.js";
import { ChatStreamToolCall, compactionJsonToSse, createAnthropicTerminatorRepairStream, createSseTransform, createSequencedEmitter, bufferedJsonTransform, composeTransforms, ensureIdentityEncoding, nonNegativeStreamInteger, translatedHeaders, headerText } from "./protocol-stream-shared.js";
import { createResponsesToAnthropicStream } from "./protocol-stream-responses-to-anthropic.js";

export function createChatToResponsesStream(): Transform {
  let responseId = `resp_${randomUUID()}`;
  let model: string | null = null;
  let createdAt = Math.floor(Date.now() / 1000);
  let completed = false;
  let created = false;
  const messages: Array<{ itemId: string; outputIndex: number;
    parts: Array<{ type: "output_text" | "refusal"; text: string }> }> = [];
  let nextOutputIndex = 0;
  let finishReason: string | null = null;
  let usage: TokenUsageMetrics | null = null;
  const emitEvent = createSequencedEmitter();
  let nextPublishedOutputIndex = 0;
  const pendingOutput = new Map<number, Array<{ event: string; payload: Record<string, unknown> }>>();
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
    const event = parseProtocolRecord(data);
    if (!event) {
      return;
    }
    const failure = responseFailureSummary(event);
    if (failure) return fail(transform, failure, isRecord(event.error) ? event.error : null);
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
      const { message, contentIndex } = startText(transform, kind);
      message.parts[contentIndex].text += value;
      const eventType = `response.${kind}.delta`;
      emit(transform, eventType, {
        type: eventType,
        // Present on every other emitter in this module and on the real Responses
        // API; a client that keys deltas by item_id saw undefined here.
        item_id: message.itemId,
        output_index: message.outputIndex,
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
        if (fn?.arguments != null && typeof fn.arguments !== "string") {
          return fail(transform, "OpenAI Chat streamed function arguments must be text.");
        }
        if (typeof fn?.name === "string" && fn.name.length > 0 && (!call.started || call.name !== fn.name)) {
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

  function emit(transform: Transform, event: string, payload: Record<string, unknown>): void {
    const index = payload.output_index;
    if (typeof index !== "number" || index < nextPublishedOutputIndex) {
      emitEvent(transform, event, payload);
      return;
    }
    const pending = pendingOutput.get(index) ?? [];
    pending.push({ event, payload });
    pendingOutput.set(index, pending);
    // A tool's name/identity can arrive after later output; publish its reserved slot first.
    for (let ready = pendingOutput.get(nextPublishedOutputIndex); ready?.[0]?.event === "response.output_item.added";
      ready = pendingOutput.get(nextPublishedOutputIndex)) {
      pendingOutput.delete(nextPublishedOutputIndex++);
      for (const item of ready) emitEvent(transform, item.event, item.payload);
    }
  }

  function startText(transform: Transform, kind: "output_text" | "refusal") {
    for (const message of messages) {
      const contentIndex = message.parts.findIndex(part => part.type === kind);
      if (contentIndex !== -1) return { message, contentIndex };
    }
    let message = messages.at(-1);
    // A new part after a reserved tool belongs after that tool, even if its identity is still pending.
    if (!message || message.outputIndex !== nextOutputIndex - 1) {
      message = { itemId: `msg_${randomUUID()}`, outputIndex: nextOutputIndex++, parts: [] };
      messages.push(message);
      emit(transform, "response.output_item.added", {
        type: "response.output_item.added",
        output_index: message.outputIndex,
        item: { id: message.itemId, type: "message", role: "assistant", status: "in_progress", content: [] }
      });
    }
    const contentIndex = message.parts.length;
    message.parts.push({ type: kind, text: "" });
    emit(transform, "response.content_part.added", {
      type: "response.content_part.added",
      item_id: message.itemId,
      output_index: message.outputIndex,
      content_index: contentIndex,
      part: kind === "refusal" ? { type: kind, refusal: "" } : { type: kind, text: "", annotations: [] }
    });
    return { message, contentIndex };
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
    const terminalReason = finishReason ?? "stop";
    const incomplete = terminalReason === "length" || terminalReason === "content_filter";
    const output: unknown[] = [];
    for (const message of messages) {
      const content = message.parts.map((part, contentIndex) => {
        const eventType = `response.${part.type}.done`;
        const value = part.type === "refusal" ? { refusal: part.text } : { text: part.text };
        const completedPart = { type: part.type, ...value, ...(part.type === "output_text" ? { annotations: [] } : {}) };
        emit(transform, eventType, {
          type: eventType,
          item_id: message.itemId,
          output_index: message.outputIndex,
          content_index: contentIndex,
          ...value
        });
        emit(transform, "response.content_part.done", {
          type: "response.content_part.done",
          item_id: message.itemId,
          output_index: message.outputIndex,
          content_index: contentIndex,
          part: completedPart
        });
        return completedPart;
      });
      const item = {
        id: message.itemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content
      };
      emit(transform, "response.output_item.done", {
        type: "response.output_item.done",
        output_index: message.outputIndex,
        item
      });
      output[message.outputIndex] = item;
    }
    for (const call of toolCalls.values()) {
      startToolCallIfReady(transform, call);
      if (!call.started) {
        throw new ProtocolConversionError("OpenAI Chat stream tool call was missing an id or function name.", 502);
      }
      if (!call.done) {
        const item = {
          id: call.itemId,
          type: "function_call",
          status: incomplete ? "incomplete" : "completed",
          call_id: call.callId,
          name: call.name,
          arguments: call.arguments
        };
        // Truncated arguments are finalized by response.incomplete, not a successful tool done event.
        if (!incomplete) {
          emit(transform, "response.function_call_arguments.done", {
            type: "response.function_call_arguments.done",
            output_index: call.outputIndex,
            item_id: call.itemId,
            arguments: call.arguments
          });
          emit(transform, "response.output_item.done", {
            type: "response.output_item.done",
            output_index: call.outputIndex,
            item
          });
        }
        output[call.outputIndex] = item;
        call.done = true;
      }
    }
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
    pendingOutput.clear();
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
      usage: usageMetricsToResponses(usage),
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
