import { anthropicRecordToResponses, rejectUnsupportedAnthropicRequestFields } from "./protocol-conversion-requests-anthropic.js";
import { isRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import { ProtocolConversionError, chatToolArguments, toolOutputText, positiveInteger, readTrimmedText, responsesSystem, rejectResponsesBackground } from "./protocol-conversion-shared.js";

export function responsesRequestToChat(rawBody: Buffer): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Responses request body must be a JSON object.", 400);
  }
  return Buffer.from(JSON.stringify(responsesRecordToChat(body)));
}

function responsesRecordToChat(body: Record<string, unknown>, inputGroups?: unknown[][]) {
  if (typeof body.model !== "string" || body.model.trim().length === 0) {
    throw new ProtocolConversionError("Responses request requires a string model.", 400);
  }
  rejectResponsesBackground(body.background);
  rejectUnsupportedResponsesChatFields(body);

  // Preserve logical Messages turns through the otherwise flat Responses input.
  const inputs = inputGroups
    ? inputGroups.map(group => responsesInputToChatMessages(undefined, group, true))
    : [responsesInputToChatMessages(body.instructions, body.input)];
  const translated: Record<string, unknown> & { messages: Array<Record<string, unknown>> } = {
    model: body.model,
    messages: inputs.flatMap(input => input.messages)
  };
  const tools = [...responsesToolsToChat(body.tools), ...inputs.flatMap(input => input.tools)];
  if (tools.length > 0) {
    translated.tools = tools;
  }
  const toolChoice = responsesToolChoiceToChat(body.tool_choice);
  if (toolChoice !== null) {
    translated.tool_choice = toolChoice;
  }
  // Only meaningful alongside tools, and OpenAI rejects the pair outright when
  // `tools` is absent. Same condition the Anthropic direction applies before it
  // synthesises `tool_choice`.
  if (body.parallel_tool_calls !== undefined && tools.length > 0) {
    translated.parallel_tool_calls = body.parallel_tool_calls === true;
  }
  const reasoningEffort = chatReasoningEffort(body.reasoning);
  if (reasoningEffort !== null) {
    translated.reasoning_effort = reasoningEffort;
  }
  const responseFormat = responsesTextFormatToChat(body.text);
  if (responseFormat) {
    translated.response_format = responseFormat;
  }

  const maxTokens = positiveInteger(body.max_output_tokens);
  if (body.max_output_tokens != null && maxTokens === null) throw new ProtocolConversionError("Responses output token limit must be a positive integer.", 400);
  if (maxTokens !== null) {
    translated.max_completion_tokens = maxTokens;
  }
  for (const field of [
    "temperature",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "seed",
    "service_tier",
    "store",
    "user",
    "stop",
    "prompt_cache_key",
    "safety_identifier"
  ]) {
    if (body[field] !== undefined) {
      translated[field] = body[field];
    }
  }
  if (isRecord(body.metadata)) {
    translated.metadata = body.metadata;
  }
  if (body.stream === true) {
    translated.stream = true;
    translated.stream_options = { include_usage: true };
  }

  return translated;
}

function chatReasoningEffort(value: unknown): string | null {
  if (!isRecord(value)) {
    return null;
  }
  return typeof value.effort === "string" && value.effort.length > 0 ? value.effort : null;
}

function rejectUnsupportedResponsesChatFields(body: Record<string, unknown>): void {
  for (const field of [
    "previous_response_id",
    "previousResponseId",
    "reasoning",
    "context_management",
    "conversation",
    "prompt",
    "truncation"
  ]) {
    if (body[field] == null && ["previous_response_id", "previousResponseId", "conversation", "prompt"].includes(field)) {
      continue;
    }
    if (field === "reasoning" && chatReasoningEffort(body.reasoning) !== null) {
      continue;
    }
    if (Object.hasOwn(body, field)) {
      throw new ProtocolConversionError(`Responses ${field} cannot be translated to OpenAI Chat.`);
    }
  }
  // `include` only asks the upstream to echo extra fields back — Codex sends
  // `["reasoning.encrypted_content"]` on every request. Chat cannot produce those
  // fields whether we forward the ask or not, so ignoring it *is* the translation;
  // refusing it made every real Codex request 422.
  if (
    Object.hasOwn(body, "response_format") ||
    Object.hasOwn(body, "modalities") ||
    Object.hasOwn(body, "audio") ||
    Object.hasOwn(body, "max_tool_calls")
  ) {
    throw new ProtocolConversionError("Responses structured text output cannot be translated to OpenAI Chat.");
  }
  // `text` splits: `format` is a schema the caller parses against and maps onto
  // Chat's `response_format`, while `verbosity` (which Codex sends on every
  // request) is a style hint with no Chat counterpart and is dropped. An unknown
  // third key stays fail-loud rather than silently discarding a constraint.
  if (isRecord(body.text)) {
    const unsupported = Object.keys(body.text).find((key) => key !== "format" && key !== "verbosity");
    if (unsupported) {
      throw new ProtocolConversionError(`Responses text.${unsupported} cannot be translated to OpenAI Chat.`);
    }
  } else if (Object.hasOwn(body, "text")) {
    throw new ProtocolConversionError("Responses text must be an object to translate to OpenAI Chat.");
  }
}

/** Responses names its schema and Chat nests it; otherwise the shape is the same. */

function responsesTextFormatToChat(value: unknown): Record<string, unknown> | null {
  const format = isRecord(value) ? value.format : null;
  if (!isRecord(format) || format.type === "text") {
    return null;
  }
  if (format.type !== "json_schema" || !isRecord(format.schema)) {
    throw new ProtocolConversionError(
      `Responses text.format type ${String(format.type)} cannot be translated to OpenAI Chat.`
    );
  }
  return {
    type: "json_schema",
    json_schema: {
      name: readTrimmedText(format.name) ?? "response",
      schema: format.schema,
      strict: format.strict === true
    }
  };
}

function responsesInputToChatMessages(
  instructions: unknown,
  value: unknown,
  singleMessage = false
): { messages: Array<Record<string, unknown>>; tools: unknown[] } {
  const messages: Array<Record<string, unknown>> = [];
  const tools: unknown[] = [];
  const instructionText = responsesSystem(instructions)
    .map((part) => typeof part.text === "string" ? part.text : "")
    .filter(Boolean)
    .join("\n");
  if (instructionText) {
    messages.push({ role: "developer", content: instructionText });
  }
  if (typeof value === "string") {
    messages.push({ role: "user", content: value });
    return { messages, tools };
  }
  if (!Array.isArray(value)) {
    throw new ProtocolConversionError("Responses input must be a string or array.", 400);
  }

  for (const item of value) {
    if (!isRecord(item)) {
      throw new ProtocolConversionError("Responses input items must be objects.", 400);
    }
    if (item.type === "message" || item.type === undefined) {
      if (typeof item.content !== "string" && !Array.isArray(item.content)) {
        throw new ProtocolConversionError("Responses message content must be a string or array.", 400);
      }
      if (!["developer", "system", "user", "assistant"].includes(String(item.role))) {
        throw new ProtocolConversionError(`Unsupported Responses message role for OpenAI Chat: ${String(item.role)}.`);
      }
      const content = responsesContentToChat(item.content, item.role === "user" || item.role === "assistant" ? item.role : "text");
      const previous = messages.at(-1);
      if (previous && item.role === previous.role &&
        (singleMessage || item.role === "assistant" && Array.isArray(previous.tool_calls))) {
        if (previous.content == null) previous.content = content;
        else if (typeof previous.content === "string" && typeof content === "string") previous.content += content;
        else previous.content = [
          ...(Array.isArray(previous.content) ? previous.content : [{ type: "text", text: previous.content }]),
          ...(typeof content === "string" ? [{ type: "text", text: content }] : content)
        ];
      } else {
        messages.push({ role: item.role, content });
      }
      continue;
    }
    // Codex declares part of its tool set inside the input rather than in `tools`,
    // on 100% of real requests. Dropping the item would leave the upstream unaware
    // of tools the very next `custom_tool_call` item then calls, so the definitions
    // are lifted into the request's tool list instead.
    if (item.type === "additional_tools") {
      tools.push(...responsesToolsToChat(item.tools));
      continue;
    }
    if (
      (item.type === "function_call" || item.type === "custom_tool_call") &&
      typeof item.call_id === "string" &&
      typeof item.name === "string"
    ) {
      // A custom tool takes freeform text where a function takes JSON; Chat has
      // only the function shape, whose `arguments` is itself a string.
      appendChatToolCall(messages, {
        id: item.call_id,
        type: "function",
        function: {
          name: item.name,
          arguments: item.type === "custom_tool_call"
            ? typeof item.input === "string" ? item.input : chatToolArguments(item.input, 400)
            : chatToolArguments(item.arguments, 400)
        }
      });
      continue;
    }
    if (
      (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
      typeof item.call_id === "string"
    ) {
      messages.push({
        role: "tool",
        tool_call_id: item.call_id,
        content: toolOutputText(item.output)
      });
      continue;
    }
    // Reasoning and compaction items carry provider-encrypted state that only the
    // issuing provider can read. Chat has no field to carry it, so it is dropped:
    // the turn loses reasoning continuity, which is the cost of a Chat upstream,
    // and refusing instead made every request with a prior turn 422.
    if (item.type === "reasoning" || item.type === "compaction") {
      continue;
    }
    // A compaction_trigger *is* content — the instruction asking for the summary.
    if (item.type === "compaction_trigger") {
      if (item.content != null && typeof item.content !== "string" && !Array.isArray(item.content)) {
        throw new ProtocolConversionError("Responses compaction_trigger content must be a string or array.", 400);
      }
      const content = responsesContentToChat(item.content, "user");
      if (typeof content !== "string" || content.trim()) messages.push({ role: "user", content });
      continue;
    }
    throw new ProtocolConversionError(`Unsupported Responses input item type for OpenAI Chat: ${item.type}.`);
  }
  return { messages, tools };
}

function appendChatToolCall(
  messages: Array<Record<string, unknown>>,
  toolCall: Record<string, unknown>
): void {
  const previous = messages.at(-1);
  if (previous?.role === "assistant") {
    const toolCalls = Array.isArray(previous.tool_calls) ? previous.tool_calls : [];
    previous.tool_calls = [...toolCalls, toolCall];
    previous.content ??= null;
    return;
  }
  messages.push({ role: "assistant", content: null, tool_calls: [toolCall] });
}

function responsesContentToChat(
  value: unknown,
  mode: "user" | "assistant" | "text"
): string | Array<Record<string, unknown>> {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  const parts = value.map((block) => {
    if (!isRecord(block)) {
      throw new ProtocolConversionError("Responses content blocks must be objects.", 400);
    }
    if ((block.type === "input_text" || block.type === "output_text") && typeof block.text === "string") {
      return { type: "text", text: block.text };
    }
    if (mode === "assistant" && block.type === "refusal" && typeof block.refusal === "string") {
      return { type: "refusal", refusal: block.refusal };
    }
    if (mode === "user" && block.type === "input_image" && typeof block.image_url === "string") {
      return {
        type: "image_url",
        image_url: {
          url: block.image_url,
          ...(typeof block.detail === "string" ? { detail: block.detail } : {})
        }
      };
    }
    throw new ProtocolConversionError(`Unsupported Responses content block type for OpenAI Chat: ${String(block.type)}.`);
  });
  if (parts.every((part) => part.type === "text")) {
    return parts.map((part) => String(part.text ?? "")).join("");
  }
  return parts;
}

function responsesToolsToChat(value: unknown): unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ProtocolConversionError("Responses tools must be an array.", 400);
  }
  return value.map((tool) => {
    if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") {
      throw new ProtocolConversionError("Only function tools can be translated to OpenAI Chat.");
    }
    const definition: Record<string, unknown> = {
      name: tool.name,
      parameters: isRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} }
    };
    if (typeof tool.description === "string") {
      definition.description = tool.description;
    }
    if (typeof tool.strict === "boolean") {
      definition.strict = tool.strict;
    }
    return { type: "function", function: definition };
  });
}

function responsesToolChoiceToChat(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (value === "auto" || value === "none" || value === "required") {
    return value;
  }
  if (isRecord(value) && value.type === "function" && typeof value.name === "string") {
    return { type: "function", function: { name: value.name } };
  }
  throw new ProtocolConversionError("Unsupported Responses tool_choice for OpenAI Chat.");
}

export function responsesRemoteV2CompactionToChat(rawBody: Buffer): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Responses request body must be a JSON object.", 400);
  }
  const input = body.input === undefined ? [] : body.input;
  const translated = responsesRecordToChat({ ...body, input, stream: false });
  translated.messages.push({
    role: "user",
    content: "Create a concise summary of the conversation so far. Respond with summary text only."
  });
  return Buffer.from(JSON.stringify(translated));
}

export function assertChatSupportsTokenCount(countTokens: boolean): void {
  if (countTokens) {
    throw new ProtocolConversionError(
      "OpenAI Chat upstream does not provide an Anthropic count_tokens equivalent.",
      501
    );
  }
}

export function anthropicRequestToChat(
  rawBody: Buffer,
  options: { countTokens?: boolean } = {}
): Buffer {
  assertChatSupportsTokenCount(options.countTokens === true);
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Anthropic request body must be a JSON object.", 400);
  }
  rejectUnsupportedAnthropicRequestFields(body);
  const { request, inputGroups } = anthropicRecordToResponses(body);
  return Buffer.from(JSON.stringify(responsesRecordToChat(request, inputGroups)));
}
