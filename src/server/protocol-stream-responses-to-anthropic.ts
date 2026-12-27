import { Transform } from "node:stream";
import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { openAiErrorToAnthropic, openAiMessageFailure, openAiInputTokensToAnthropic, openAiReasoningToAnthropic, openAiResponseToAnthropic, openAiStopReason, usageMetricsToAnthropic, parseToolArguments, ProtocolConversionError } from "./protocol-conversion.js";
import { isRecord } from "./http-utils.js";
import { parseProtocolRecord, sameToolInput } from "./protocol-json.js";
import type { UpstreamResponseTransform } from "./upstream-client.js";
import { mergeUsage } from "./usage-merge.js";
import { normalizeUsageRecord } from "./usage-record.js";
import type { TokenUsageMetrics } from "./usage-types.js";
import { AnthropicStreamBlock, createSseTransform, bufferedJsonTransform, ensureIdentityEncoding, readIndex, translatedHeaders, headerText } from "./protocol-stream-shared.js";

export function createResponsesToAnthropicStream(): Transform {
  const messageId = `msg_${randomUUID()}`;
  let model: string | null = null;
  let sourceUsage: TokenUsageMetrics | null = null;
  let messageStarted = false;
  let completed = false;
  let nextBlockIndex = 0;
  let lastStartedBlock: AnthropicStreamBlock | null = null;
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
    const event = parseProtocolRecord(data);
    if (!event) return;
    if (event.type === "error" || event.error != null || event.type === "response.failed") {
      completed = true;
      const source = event.type === "response.failed" && isRecord(event.response) ? event.response : event;
      emit(transform, "error", openAiErrorToAnthropic(source, 502));
      return;
    }

    if (event.type === "response.created" || event.type === "response.in_progress") {
      ensureMessageStart(transform, isRecord(event.response) ? event.response : null);
      return;
    }

    if (event.type === "response.output_item.added" && isRecord(event.item)) {
      const outputIndex = readIndex(event.output_index);
      if (event.item.type === "function_call" || event.item.type === "custom_tool_call") {
        const custom = event.item.type === "custom_tool_call";
        const block = ensureToolBlock(transform, outputIndex, event.item, custom);
        const input = custom ? event.item.input : event.item.arguments;
        updateToolInput(transform, block, input, "snapshot");
        if (!custom) emitFunctionArguments(transform, block);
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
      const raw = event.type === "response.reasoning_text.delta";
      summaryPart(transform, readIndex(event.output_index), readIndex(raw ? event.content_index : event.summary_index), event.delta, "delta", raw);
      return;
    }

    if (event.type === "response.reasoning_text.done" || event.type === "response.reasoning_summary_text.done" || event.type === "response.reasoning_summary_part.done" ||
      event.type === "response.reasoning_summary_part.added") {
      const text = isRecord(event.part) ? event.part.text : event.text;
      const raw = event.type === "response.reasoning_text.done";
      if (typeof text === "string") summaryPart(transform, readIndex(event.output_index), readIndex(raw ? event.content_index : event.summary_index),
        text, event.type.endsWith(".done") ? "done" : "snapshot", raw);
      return;
    }

    if (event.type === "response.function_call_arguments.delta") {
      const block = ensureToolBlock(transform, readIndex(event.output_index), event);
      updateToolInput(transform, block, event.delta, "delta");
      emitFunctionArguments(transform, block);
      return;
    }

    if (event.type === "response.function_call_arguments.done") {
      const block = ensureToolBlock(transform, readIndex(event.output_index), event);
      updateToolInput(transform, block, event.arguments, "done");
      emitFunctionArguments(transform, block);
      stopBlock(transform, block);
      return;
    }

    if (event.type === "response.custom_tool_call_input.delta") {
      // Accumulated but not forwarded: the fragments of a JSON string are not
      // themselves valid JSON, and a custom tool's freeform text has to be
      // wrapped into an object before it can go out as `input_json_delta`. The
      // whole input is emitted once the item closes.
      const block = ensureToolBlock(transform, readIndex(event.output_index), event, true);
      updateToolInput(transform, block, event.delta, "delta");
      return;
    }

    if (event.type === "response.custom_tool_call_input.done") {
      const block = ensureToolBlock(transform, readIndex(event.output_index), event, true);
      updateToolInput(transform, block, event.input, "done");
      emitCustomToolInput(transform, block);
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
    }
  }

  function ensureMessageStart(transform: Transform, response: Record<string, unknown> | null): void {
    updateResponse(response);
    if (messageStarted) {
      return;
    }
    messageStarted = true;
    const usage = usageMetricsToAnthropic(sourceUsage);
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
      // Merge source counters before projecting their cache dialect to Messages.
      sourceUsage = mergeUsage(sourceUsage, normalizeUsageRecord(response.usage));
    }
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
  ): boolean {
    if (completed) return false;
    if (block.outputIndex >= 0 && lastStartedBlock && (block.outputIndex < lastStartedBlock.outputIndex ||
      block.outputIndex === lastStartedBlock.outputIndex && block.contentIndex < lastStartedBlock.contentIndex)) {
      completed = true;
      emit(transform, "error", { type: "error", error: { type: "api_error",
        message: block.type === "reasoning"
          ? "OpenAI reasoning state cannot be reconciled with the blocks already delivered."
          : "OpenAI content order cannot be reconciled with the blocks already delivered." } });
      return false;
    }
    block.started = true;
    block.blockIndex = nextBlockIndex++;
    // The unindexed output_text fallback follows the structured output.
    if (block.outputIndex >= 0) lastStartedBlock = block;
    emit(transform, "content_block_start", {
      type: "content_block_start",
      index: block.blockIndex,
      content_block: contentBlock
    });
    return true;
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
    if (completed || !text) return;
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
    if (completed) return;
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
    if (block.customTool !== undefined && block.customTool !== customTool || block.started && (
      typeof item.call_id === "string" && item.call_id !== block.callId ||
      typeof item.name === "string" && item.name !== block.name
    )) {
      failTool(transform);
      return block;
    }
    block.customTool = customTool;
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

  function failTool(transform: Transform, message = "OpenAI tool identity or input cannot be reconciled with the tool already received."): void {
    completed = true;
    emit(transform, "error", { type: "error", error: { type: "api_error",
      message } });
  }

  function updateToolInput(transform: Transform, block: AnthropicStreamBlock, value: unknown, kind: "delta" | "snapshot" | "done"): void {
    if (completed) return;
    if (kind !== "delta" && !block.customTool && isRecord(value)) {
      const snapshot = JSON.stringify(value);
      value = block.arguments && sameToolInput(block.arguments, snapshot) ? block.arguments : snapshot;
    }
    if (typeof value !== "string" && (value != null || kind === "delta")) {
      return failTool(transform, "OpenAI tool input must be text or a function argument object.");
    }
    if (typeof value === "string") {
      if (kind === "snapshot" && !block.inputDone && !block.stopped && block.arguments.startsWith(value)) return;
      if (kind !== "delta" && (kind === "snapshot" || !block.customTool) && !value.startsWith(block.arguments) ||
        (block.inputDone || block.stopped) && (kind === "delta" ? Boolean(value) : value !== block.arguments)) {
        return failTool(transform);
      }
      block.arguments = kind === "delta" ? block.arguments + value : value;
    }
    if (kind === "done" && !block.customTool) {
      try {
        parseToolArguments(block.arguments, 502, "OpenAI function call arguments were not valid JSON.",
          "OpenAI function call arguments were not a JSON object.");
      } catch (error) {
        if (!(error instanceof ProtocolConversionError)) throw error;
        return failTool(transform, error.message);
      }
    }
    // Input completion is independent of whether a late identity has opened the client block yet.
    if (kind === "done") block.inputDone = true;
  }

  function emitFunctionArguments(transform: Transform, block: AnthropicStreamBlock): void {
    if (completed || !block.started || block.stopped || block.arguments.length === (block.emittedArgumentsLength ?? 0)) return;
    const partial_json = block.arguments.slice(block.emittedArgumentsLength ?? 0);
    block.emittedArgumentsLength = block.arguments.length;
    emit(transform, "content_block_delta", { type: "content_block_delta", index: block.blockIndex,
      delta: { type: "input_json_delta", partial_json } });
  }

  function emitCustomToolInput(transform: Transform, block: AnthropicStreamBlock): void {
    if (completed || !block.started || block.inputEmitted) return;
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
    kind: "delta" | "snapshot" | "done", raw = false): void {
    const block = ensureBlock(outputIndex, -1, "reasoning");
    const parts = raw ? block.rawParts ??= new Map() : block.summaryParts ??= new Map();
    const part = parts.get(index) ?? { text: "", sent: 0, done: false };
    if (kind !== "delta" && !value.startsWith(part.text) ||
      (part.done || block.stopped) && (kind === "delta" ? Boolean(value) : value !== part.text)) return failText(transform);
    part.text = kind === "delta" ? part.text + value : value;
    part.done ||= kind === "done";
    parts.set(index, part);
    // A public summary can accompany raw content; select one at item completion, as JSON does.
    if (raw) return;
    // Later parts cannot be sent until the preceding part's final length is known.
    let cursor = block.summaryCursor ?? 0;
    for (let ready = parts.get(cursor); ready; ready = parts.get(++cursor)) {
      const thinking = ready.text.slice(ready.sent);
      if (thinking) {
        ensureReasoningBlock(transform, outputIndex);
        if (completed) return;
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
    terminal: false | "completed" | "incomplete" = false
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
      if (completed) return false;
      if (!block.started) {
        throw new ProtocolConversionError("OpenAI tool call stream item was missing call_id or name.", 502);
      }
      // A custom tool names its payload `input`, a function names it `arguments`.
      // Refusing the item instead killed the whole stream, while the request
      // direction has always translated the matching input item.
      const incomplete = terminal === "incomplete" || !terminal && item.status === "incomplete";
      updateToolInput(transform, block, customTool ? item.input : item.arguments, incomplete ? "snapshot" : "done");
      if (completed) return false;
      if (customTool) emitCustomToolInput(transform, block);
      else emitFunctionArguments(transform, block);
      if (terminal || !incomplete) stopBlock(transform, block);
      return true;
    }
    if (item.type === "reasoning") {
      const block = ensureBlock(outputIndex, -1, "reasoning");
      const state = item.encrypted_content;
      if (typeof state === "string" && state) {
        if ((block.stopped || block.encryptedContent !== undefined) && state !== block.encryptedContent) {
          completed = true;
          emit(transform, "error", { type: "error", error: { type: "api_error",
            message: "OpenAI reasoning state cannot be reconciled with the blocks already delivered." } });
          return false;
        }
        block.encryptedContent = state;
      }
      const rawContent = item.content;
      if (Array.isArray(rawContent)) {
        if (block.rawParts && [...block.rawParts.keys()].some(index => index >= rawContent.length)) {
          failText(transform);
          return false;
        }
        for (const [index, part] of rawContent.entries()) {
          summaryPart(transform, outputIndex, index, isRecord(part) && typeof part.text === "string" ? part.text : "", "done", true);
          if (completed) return false;
        }
      }
      const summary = item.summary;
      const hasSummary = Array.isArray(summary) && summary.some(part => isRecord(part) && typeof part.text === "string" && part.text);
      if (block.rawParts?.size) {
        const content: Array<{ type: "reasoning_text"; text: string }> = [];
        for (let i = 0; i < block.rawParts.size; i++) {
          const part = block.rawParts.get(i);
          if (!part) { failText(transform); return false; }
          content.push({ type: "reasoning_text", text: part.text });
        }
        block.rawContent = content;
      }
      if (block.rawContent && !hasSummary && ![...(block.summaryParts?.values() ?? [])].some(part => part.text)) {
        const text = block.rawContent.map(part => part.text).join("");
        if (!text.startsWith(block.text) || block.stopped && text !== block.text) {
          failText(transform);
          return false;
        }
        const thinking = text.slice(block.text.length);
        if (thinking) {
          ensureReasoningBlock(transform, outputIndex);
          if (completed) return false;
          emit(transform, "content_block_delta", { type: "content_block_delta", index: block.blockIndex,
            delta: { type: "thinking_delta", thinking } });
          block.text = text;
        }
      }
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
    const anthropic = openAiReasoningToAnthropic({ encrypted_content: block.encryptedContent,
      summary: [...(block.summaryParts?.values() ?? [])].some(part => part.text) ? [{ text: block.text }] : [],
      content: block.rawContent });
    if (!anthropic) return false;
    if (anthropic.type === "redacted_thinking") {
      ensureMessageStart(transform, null);
      if (!startBlock(transform, block, anthropic)) return false;
    } else {
      emit(transform, "content_block_delta", { type: "content_block_delta", index: block.blockIndex,
        delta: { type: "signature_delta", signature: anthropic.signature } });
    }
    stopBlock(transform, block);
    return true;
  }

  function stopBlock(transform: Transform, block: AnthropicStreamBlock): void {
    if (completed || !block.started || block.stopped) {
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
    const upstreamStopReason = openAiStopReason(response);
    const terminal = upstreamStopReason === "max_tokens" || upstreamStopReason === "refusal" ? "incomplete" : "completed";
    const output = Array.isArray(response.output) ? response.output : [];
    let hasContent = false;
    for (let outputIndex = 0; outputIndex < output.length; outputIndex += 1) {
      if (isRecord(output[outputIndex])) {
        const delivered = finishOutputItem(transform, outputIndex, output[outputIndex], terminal);
        if (output[outputIndex].type === "message" && delivered) hasContent = true;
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
      if (block.type === "tool_use" && !block.stopped) {
        if (!block.started) return failTool(transform, "OpenAI tool call stream item was missing call_id or name.");
        updateToolInput(transform, block, block.arguments, terminal === "incomplete" ? "snapshot" : "done");
        if (completed) return;
        if (block.customTool) emitCustomToolInput(transform, block);
        else emitFunctionArguments(transform, block);
        stopBlock(transform, block);
      } else if (block.type === "reasoning" && (block.summaryParts || block.rawParts) && !block.stopped) {
        finishOutputItem(transform, block.outputIndex, { type: "reasoning" }, terminal);
        if (completed) return;
      } else stopBlock(transform, block);
    }
    // Refusal and truncation outrank tools, even when the final output omits them.
    const stopReason = upstreamStopReason === "end_turn" && sawToolUse
      ? "tool_use"
      : upstreamStopReason;
    emit(transform, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: sourceUsage ? usageMetricsToAnthropic(sourceUsage) : { output_tokens: 0 }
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
