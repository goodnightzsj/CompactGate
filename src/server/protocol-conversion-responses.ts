import { randomUUID } from "node:crypto";
import { isRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import { responseFailureSummary } from "./usage-error.js";
import { ProtocolConversionError, encodeCompactGateState, encodeCompactGateCompactionSummary, anthropicIncompleteDetails, openAiErrorToAnthropic, openAiMessageFailure, openAiUsageToAnthropic, openAiStopReason, anthropicErrorToOpenAi, anthropicUsageToResponses, chatUsageToResponses, serializeAnthropicToolInput, parseToolArguments, nonNegativeInteger , chatToolArguments } from "./protocol-conversion-shared.js";

export function anthropicMessageToResponses(rawBody: Buffer, status: number): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Anthropic response body was not a JSON object.", 502);
  }
  if (status >= 400 || responseFailureSummary(body)) {
    return Buffer.from(JSON.stringify(anthropicErrorToOpenAi(body, status)));
  }

  if (!Array.isArray(body.content)) throw new ProtocolConversionError("Anthropic message did not include a content array.", 502);
  const incomplete = anthropicIncompleteDetails(body.stop_reason);
  const content = body.content;
  const output: unknown[] = [];
  const outputText: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) {
      continue;
    }
    if (block.type === "text" && typeof block.text === "string") {
      outputText.push(block.text);
      output.push({
        id: `msg_${randomUUID()}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: block.text, annotations: [] }]
      });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      output.push({
        id: `rs_${randomUUID()}`,
        type: "reasoning",
        summary: [{ type: "summary_text", text: block.thinking }],
        encrypted_content: encodeCompactGateState({
          kind: "anthropic_thinking",
          thinking: block.thinking,
          signature: typeof block.signature === "string" ? block.signature : ""
        })
      });
    } else if (block.type === "redacted_thinking" && typeof block.data === "string") {
      output.push({
        id: `rs_${randomUUID()}`,
        type: "reasoning",
        summary: [],
        encrypted_content: encodeCompactGateState({ kind: "anthropic_redacted_thinking", data: block.data })
      });
    } else if (block.type === "tool_use") {
      if (typeof block.id !== "string" || typeof block.name !== "string") {
        throw new ProtocolConversionError("Anthropic tool use must include a string id and name.", 502);
      }
      output.push({
        id: `fc_${randomUUID()}`,
        type: "function_call",
        status: incomplete ? "incomplete" : "completed",
        call_id: block.id,
        name: block.name,
        arguments: serializeAnthropicToolInput(block.input, 502)
      });
    }
  }

  const usage = anthropicUsageToResponses(body.usage);
  const response: Record<string, unknown> = {
    id: typeof body.id === "string" ? body.id : `resp_${randomUUID()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: incomplete ? "incomplete" : "completed",
    model: typeof body.model === "string" ? body.model : null,
    output,
    output_text: outputText.join(""),
    error: null,
    incomplete_details: incomplete
  };
  if (usage) {
    response.usage = usage;
  }
  return Buffer.from(JSON.stringify(response));
}

export function anthropicMessageToResponsesCompaction(rawBody: Buffer, status: number): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Anthropic compaction response body was not a JSON object.", 502);
  }
  if (status >= 400 || responseFailureSummary(body)) {
    return Buffer.from(JSON.stringify(anthropicErrorToOpenAi(body, status)));
  }

  const content = Array.isArray(body.content) ? body.content : [];
  const summary = content.reduce<string | null>((current, block) => {
    if (!isRecord(block) || block.type !== "compaction" || typeof block.content !== "string") {
      return current;
    }
    return block.content.trim() ? block.content : current;
  }, null);
  if (!summary) {
    throw new ProtocolConversionError(
      "Anthropic compaction response did not include a readable compaction block.",
      502
    );
  }

  const response: Record<string, unknown> = {
    id: typeof body.id === "string" ? body.id : `resp_${randomUUID()}`,
    object: "response.compaction",
    created_at: Math.floor(Date.now() / 1000),
    output: [{
      type: "compaction",
      encrypted_content: encodeCompactGateCompactionSummary(summary)
    }]
  };
  const usage = anthropicUsageToResponses(body.usage);
  if (usage) {
    response.usage = usage;
  }
  return Buffer.from(JSON.stringify(response));
}

export function chatCompletionToResponses(rawBody: Buffer, status: number): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("OpenAI Chat response body was not a JSON object.", 502);
  }
  if (status >= 400 || body.error != null) {
    return Buffer.from(JSON.stringify(body));
  }
  const failure = responseFailureSummary(body);
  if (failure) return Buffer.from(JSON.stringify({ error: { message: failure, type: "upstream_error", code: null } }));

  const choices = Array.isArray(body.choices) ? body.choices : [];
  if (choices.length === 0 || !isRecord(choices[0])) {
    throw new ProtocolConversionError("OpenAI Chat response did not include a choice.", 502);
  }
  if (choices.length > 1) {
    throw new ProtocolConversionError("OpenAI Chat responses with multiple choices cannot be translated.", 502);
  }
  const choice = choices[0];
  const message = isRecord(choice.message) ? choice.message : null;
  if (!message || message.role !== "assistant") {
    throw new ProtocolConversionError("OpenAI Chat response choice did not include an assistant message.", 502);
  }

  const output: unknown[] = [];
  const outputText: string[] = [];
  const content = chatResponseContentToResponses(message.content);
  if (content.length > 0) {
    output.push({
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content
    });
    for (const part of content) {
      if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") {
        outputText.push(part.text);
      }
    }
  }
  if (typeof message.refusal === "string" && message.refusal.length > 0) {
    output.push({
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "refusal", refusal: message.refusal }]
    });
  }
  const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : "stop";
  const incomplete = finishReason === "length" || finishReason === "content_filter";
  const toolCalls = chatToolCallsToResponses(message.tool_calls, incomplete ? "incomplete" : "completed");
  output.push(...toolCalls);
  const response: Record<string, unknown> = {
    id: typeof body.id === "string" ? body.id : `resp_${randomUUID()}`,
    object: "response",
    created_at: nonNegativeInteger(body.created) ?? Math.floor(Date.now() / 1000),
    status: incomplete ? "incomplete" : "completed",
    model: typeof body.model === "string" ? body.model : null,
    output,
    output_text: outputText.join(""),
    error: null,
    incomplete_details: incomplete
      ? { reason: finishReason === "content_filter" ? "content_filter" : "max_output_tokens" }
      : null
  };
  const usage = chatUsageToResponses(body.usage);
  if (usage) {
    response.usage = usage;
  }
  return Buffer.from(JSON.stringify(response));
}

export function chatCompletionToResponsesCompaction(rawBody: Buffer, status: number): Buffer {
  const response = parseProtocolRecord(chatCompletionToResponses(rawBody, status));
  if (!response || status >= 400 || response.error != null) {
    return Buffer.from(JSON.stringify(response ?? { error: "Chat compaction response was invalid." }));
  }
  // A truncated summary (finish_reason "length" reports status "incomplete") is
  // still a summary, and the conversation's whole memory rides on it. Only the
  // absence of text is a failure — and it must be a loud one, because the caller
  // wraps whatever comes back in compaction events and announces completion.
  const summary = typeof response.output_text === "string" ? response.output_text.trim() : "";
  if (!summary) {
    throw new ProtocolConversionError("OpenAI Chat compaction response did not include summary text.", 502);
  }
  const compacted: Record<string, unknown> = {
    id: typeof response.id === "string" ? response.id : `resp_${randomUUID()}`,
    object: "response.compaction",
    created_at: typeof response.created_at === "number" ? response.created_at : Math.floor(Date.now() / 1000),
    status: "completed",
    model: response.model,
    output: [{
      type: "compaction",
      encrypted_content: encodeCompactGateCompactionSummary(summary)
    }],
    usage: response.usage ?? null
  };
  return Buffer.from(JSON.stringify(compacted));
}

function chatResponseContentToResponses(value: unknown): Array<Record<string, unknown>> {
  if (typeof value === "string") {
    return value.length > 0 ? [{ type: "output_text", text: value, annotations: [] }] : [];
  }
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ProtocolConversionError("OpenAI Chat response content was not text or an array.", 502);
  }
  return value.map((part) => {
    if (!isRecord(part)) {
      throw new ProtocolConversionError("OpenAI Chat response content parts must be objects.", 502);
    }
    if (part.type === "text" && typeof part.text === "string") {
      return { type: "output_text", text: part.text, annotations: [] };
    }
    if (part.type === "refusal" && typeof part.refusal === "string") {
      return { type: "refusal", refusal: part.refusal };
    }
    throw new ProtocolConversionError(`Unsupported OpenAI Chat response content type: ${String(part.type)}.`, 502);
  });
}

function chatToolCallsToResponses(value: unknown, status: "incomplete" | "completed"): Array<Record<string, unknown>> {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ProtocolConversionError("OpenAI Chat tool_calls must be an array.", 502);
  }
  return value.map((call) => {
    if (
      !isRecord(call) ||
      call.type !== "function" ||
      typeof call.id !== "string" ||
      !isRecord(call.function) ||
      typeof call.function.name !== "string"
    ) {
      throw new ProtocolConversionError("Only OpenAI Chat function tool calls can be translated.", 502);
    }
    return {
      id: `fc_${randomUUID()}`,
      type: "function_call",
      status,
      call_id: call.id,
      name: call.function.name,
      arguments: chatToolArguments(call.function.arguments, 502)
    };
  });
}

export function chatCompletionToAnthropic(rawBody: Buffer, status: number): Buffer {
  return openAiResponseToAnthropic(chatCompletionToResponses(rawBody, status), status);
}

export function openAiResponseToAnthropic(rawBody: Buffer, status: number): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("OpenAI response body was not a JSON object.", 502);
  }
  const error = status >= 400 ? openAiErrorToAnthropic(body, status) : openAiMessageFailure(body, status);
  if (error) return Buffer.from(JSON.stringify(error));

  if (!Array.isArray(body.output) && typeof body.output_text !== "string") {
    throw new ProtocolConversionError("OpenAI response did not include output or output_text.", 502);
  }
  const output = Array.isArray(body.output) ? body.output : [];
  const content = output.flatMap((item) => openAiOutputItemToAnthropic(item));
  if (!content.some(block => block.type === "text") && typeof body.output_text === "string" && body.output_text.length > 0) {
    content.push({ type: "text", text: body.output_text });
  }
  const response: Record<string, unknown> = {
    id: anthropicMessageId(body.id),
    type: "message",
    role: "assistant",
    model: typeof body.model === "string" ? body.model : null,
    content,
    stop_reason: openAiStopReason(body),
    stop_sequence: null,
    usage: openAiUsageToAnthropic(body.usage)
  };
  return Buffer.from(JSON.stringify(response));
}

function openAiOutputItemToAnthropic(value: unknown): Array<Record<string, unknown>> {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new ProtocolConversionError("OpenAI output items must be objects.", 502);
  }
  if (value.type === "message") {
    if (!Array.isArray(value.content)) {
      return [];
    }
    return value.content.map((part) => {
      if (!isRecord(part)) {
        throw new ProtocolConversionError("OpenAI message content parts must be objects.", 502);
      }
      if (part.type === "output_text" && typeof part.text === "string") {
        return { type: "text", text: part.text };
      }
      if (part.type === "refusal" && typeof part.refusal === "string") {
        return { type: "text", text: part.refusal };
      }
      throw new ProtocolConversionError(`Unsupported OpenAI output content type: ${String(part.type)}.`, 502);
    });
  }
  if (
    (value.type === "function_call" || value.type === "custom_tool_call") &&
    typeof value.call_id === "string" &&
    typeof value.name === "string"
  ) {
    // A custom tool names its payload `input` and carries freeform text, where a
    // function names it `arguments` and carries JSON. The request direction and the
    // streaming response have always translated both; only this non-streaming leg
    // still 502'd on the custom shape, so an upstream that answered a Codex tool
    // call without streaming failed here instead of reaching the client.
    return [{
      type: "tool_use",
      id: value.call_id,
      name: value.name,
      input: value.type === "custom_tool_call"
        ? typeof value.input === "string"
          ? { input: value.input }
          : parseToolArguments(value.input, 502, "OpenAI custom tool call input was not text or a JSON object.")
        : parseToolArguments(
            value.arguments,
            502,
            "OpenAI function call arguments were not valid JSON.",
            "OpenAI function call arguments were not a JSON object."
          )
    }];
  }
  if (value.type === "reasoning") {
    const block = openAiReasoningToAnthropic(value);
    return block ? [block] : [];
  }
  throw new ProtocolConversionError(`Unsupported OpenAI output item type: ${value.type}.`, 502);
}

function anthropicMessageId(value: unknown): string {
  if (typeof value === "string" && value.startsWith("msg_")) {
    return value;
  }
  return `msg_${randomUUID()}`;
}

export function openAiInputTokensToAnthropic(rawBody: Buffer, status: number): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("OpenAI input-token response was not a JSON object.", 502);
  }
  if (status >= 400 || responseFailureSummary(body)) {
    return Buffer.from(JSON.stringify(openAiErrorToAnthropic(body, status)));
  }
  const inputTokens = nonNegativeInteger(body.input_tokens);
  if (inputTokens === null) {
    throw new ProtocolConversionError("OpenAI input-token response did not include input_tokens.", 502);
  }
  return Buffer.from(JSON.stringify({ input_tokens: inputTokens }));
}

export function openAiReasoningToAnthropic(
  value: Record<string, unknown>
): Record<string, unknown> | null {
  const summary = Array.isArray(value.summary)
    ? value.summary.flatMap((part) =>
        isRecord(part) && typeof part.text === "string" ? [part.text] : []
      ).join("")
    : "";
  const encryptedContent = typeof value.encrypted_content === "string" ? value.encrypted_content : "";
  const content = Array.isArray(value.content) ? value.content.filter(part =>
    isRecord(part) && part.type === "reasoning_text" && typeof part.text === "string") : [];
  const thinking = summary || content.map(part => part.text).join("");
  if (!thinking && !encryptedContent) {
    return null;
  }
  const state = encodeCompactGateState({
    kind: "openai_reasoning",
    encrypted_content: encryptedContent,
    summary,
    ...(content.length ? { content } : {})
  });
  return thinking
    ? { type: "thinking", thinking, signature: state }
    : { type: "redacted_thinking", data: state };
}
