import { isRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import { ProtocolConversionError, decodeCompactGateState, encodeCompactGateCompactionSummary, decodeCompactGateCompactionSummary, serializeAnthropicToolInput, parseToolArguments, toolOutputText, positiveInteger, finiteNumber, readTrimmedText, hasCompactionTrigger, responsesSystem, rejectResponsesBackground } from "./protocol-conversion-shared.js";

const ANTHROPIC_COMPACTION_TRIGGER_TOKENS = 50_000;

export function responsesRequestToAnthropic(rawBody: Buffer): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Responses request body must be a JSON object.", 400);
  }
  return responsesRecordToAnthropic(body, hasCompactionTrigger(body.input));
}

export function responsesCompactRequestToAnthropic(rawBody: Buffer): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Compact request body must be a JSON object.", 400);
  }
  return responsesRecordToAnthropic(body, true);
}

function responsesRecordToAnthropic(
  body: Record<string, unknown>,
  compaction: boolean
): Buffer {
  if (typeof body.model !== "string" || body.model.trim().length === 0) {
    throw new ProtocolConversionError("Responses request requires a string model.", 400);
  }
  rejectResponsesBackground(body.background);
  if (body.previous_response_id != null || body.previousResponseId != null) {
    throw new ProtocolConversionError(
      "previous_response_id cannot be translated without the provider-owned response history."
    );
  }
  if (body.conversation != null) {
    throw new ProtocolConversionError(
      "conversation cannot be translated without the provider-owned conversation history."
    );
  }
  if (body.prompt != null) {
    throw new ProtocolConversionError("prompt cannot be translated without the provider-owned prompt template.");
  }

  const input = responsesInputToAnthropicMessages(body.input, compaction);
  const translated: Record<string, unknown> = {
    model: body.model,
    messages: input.messages
  };
  if (body.service_tier != null) {
    if (body.service_tier !== "auto" && body.service_tier !== "default") {
      throw new ProtocolConversionError("Responses service_tier cannot be translated to Anthropic Messages.");
    }
    translated.service_tier = body.service_tier === "default" ? "standard_only" : "auto";
  }
  if (body.text !== undefined) {
    if (!isRecord(body.text) || Object.keys(body.text).some(key => key !== "format" && key !== "verbosity")) {
      throw new ProtocolConversionError("Responses text cannot be translated to Anthropic Messages.");
    }
    const format = body.text.format;
    if (format !== undefined) {
      if (!isRecord(format) || (format.type !== "text" && (format.type !== "json_schema" || !isRecord(format.schema)))) {
        throw new ProtocolConversionError("Responses text.format cannot be translated to Anthropic Messages.");
      }
      if (format.type === "json_schema") translated.output_config = { format: { type: "json_schema", schema: format.schema } };
    }
  }
  const system = [...responsesSystem(body.instructions), ...input.system];
  if (system.length > 0) {
    translated.system = system;
  }
  const tools = [...responsesToolsToAnthropic(body.tools), ...input.tools];
  if (tools.length > 0) {
    translated.tools = tools;
  }
  const toolChoice = responsesToolChoiceToAnthropic(body.tool_choice);
  if (toolChoice) {
    translated.tool_choice = toolChoice;
  }
  const limit = body.max_output_tokens ?? body.max_tokens;
  const explicitMax = positiveInteger(limit);
  if (limit != null && explicitMax === null) throw new ProtocolConversionError("Responses output token limit must be a positive integer.", 400);
  let maxTokens = explicitMax ?? 8192;
  const temperature = finiteNumber(body.temperature);
  if (temperature !== null) {
    translated.temperature = temperature;
  }
  const topP = finiteNumber(body.top_p);
  if (topP !== null) {
    translated.top_p = topP;
  }
  const thinking = responsesThinkingToAnthropic(body.reasoning);
  if (thinking) {
    if (explicitMax === null) {
      maxTokens = Math.max(maxTokens, thinking.budget_tokens + 1024);
    } else {
      if (explicitMax <= 1024) throw new ProtocolConversionError("Anthropic thinking requires an output limit greater than 1024.");
      // Reserve room for the answer without raising the caller's hard cap.
      thinking.budget_tokens = Math.min(thinking.budget_tokens, Math.max(1024, explicitMax - 1024));
    }
    translated.thinking = thinking;
  }
  translated.max_tokens = maxTokens;
  // Only meaningful alongside tools: Anthropic can express "no parallel calls" only
  // inside tool_choice, so a request that disabled parallel calls without naming a
  // choice had the instruction dropped entirely and the upstream was free to fan
  // out. But synthesizing a tool_choice for a request that declares no tools at all
  // sends a directive about tools that do not exist.
  if (body.parallel_tool_calls === false && tools.length > 0) {
    translated.tool_choice = { ...(toolChoice ?? { type: "auto" }), disable_parallel_tool_use: true };
  }
  if (body.stream === true) {
    translated.stream = true;
  }
  if (compaction) {
    translated.context_management = {
      edits: [{
        type: "compact_20260112",
        trigger: { type: "input_tokens", value: ANTHROPIC_COMPACTION_TRIGGER_TOKENS },
        pause_after_compaction: true
      }]
    };
  }

  return Buffer.from(JSON.stringify(translated));
}

function responsesInputToAnthropicMessages(value: unknown, allowCompactionTrigger: boolean): {
  messages: Array<Record<string, unknown>>;
  system: Array<Record<string, unknown>>;
  tools: unknown[];
} {
  if (typeof value === "string") {
    return {
      messages: [{ role: "user", content: [{ type: "text", text: value }] }],
      system: [],
      tools: []
    };
  }
  if (!Array.isArray(value)) {
    throw new ProtocolConversionError("Responses input must be a string or array.", 400);
  }

  const messages: Array<Record<string, unknown>> = [];
  const system: Array<Record<string, unknown>> = [];
  const tools: unknown[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      throw new ProtocolConversionError("Responses input items must be objects.", 400);
    }
    if (item.type === "message" || item.type === undefined) {
      if (!["developer", "system", "user", "assistant"].includes(String(item.role))) {
        throw new ProtocolConversionError(`Unsupported Responses message role for Anthropic Messages: ${String(item.role)}.`);
      }
      if (typeof item.content !== "string" && !Array.isArray(item.content)) {
        throw new ProtocolConversionError("Responses message content must be a string or array.", 400);
      }
      const content = responsesContentToAnthropic(item.content, item.role === "assistant");
      if (item.role === "system" || item.role === "developer") {
        system.push(...content.filter(isRecord));
      } else {
        const role = item.role === "assistant" ? "assistant" : "user";
        pushAnthropicMessage(messages, role, content);
      }
    } else if (item.type === "additional_tools") {
      // Codex declares part of its tool set inside the input rather than in
      // `tools`, on 100% of real requests. Refusing the item made every Codex
      // request 422 here; dropping it would leave the upstream unaware of tools
      // the very next custom_tool_call item goes on to call.
      tools.push(...responsesToolsToAnthropic(item.tools));
    } else if (
      (item.type === "function_call" || item.type === "custom_tool_call") &&
      typeof item.call_id === "string" &&
      typeof item.name === "string"
    ) {
      pushAnthropicMessage(messages, "assistant", [{
        type: "tool_use",
        id: item.call_id,
        name: item.name,
        // A custom tool takes freeform text where a function takes JSON, and
        // Anthropic's tool_use.input is always an object — so the raw text is
        // carried under a single key rather than being parsed as JSON it is not.
        input: item.type === "custom_tool_call"
          ? typeof item.input === "string"
            ? { input: item.input }
            : parseToolArguments(item.input, 400, "Custom tool call input must be text or a JSON object.")
          : parseToolArguments(item.arguments, 400, "Function call arguments must be a JSON object.")
      }]);
    } else if (
      (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
      typeof item.call_id === "string"
    ) {
      pushAnthropicMessage(messages, "user", [{
        type: "tool_result",
        tool_use_id: item.call_id,
        content: Array.isArray(item.output) ? responsesContentToAnthropic(item.output) : toolOutputText(item.output)
      }]);
    } else if (item.type === "reasoning") {
      const state = decodeCompactGateState(item.encrypted_content);
      if (state?.kind === "anthropic_thinking" && typeof state.thinking === "string") {
        const thinking: Record<string, unknown> = { type: "thinking", thinking: state.thinking };
        if (typeof state.signature === "string" && state.signature.length > 0) {
          thinking.signature = state.signature;
        }
        pushAnthropicMessage(messages, "assistant", [thinking]);
      } else if (state?.kind === "anthropic_redacted_thinking" && typeof state.data === "string") {
        pushAnthropicMessage(messages, "assistant", [{ type: "redacted_thinking", data: state.data }]);
      } else {
        throw new ProtocolConversionError("Opaque reasoning state was not created by CompactGate.");
      }
    } else if (item.type === "compaction") {
      const summary = decodeCompactGateCompactionSummary(item.encrypted_content);
      if (!summary) {
        throw new ProtocolConversionError("Opaque compaction state was not created by CompactGate.");
      }
      pushAnthropicMessage(messages, "assistant", [{ type: "compaction", content: summary }]);
    } else if (item.type === "compaction_trigger") {
      if (!allowCompactionTrigger) {
        throw new ProtocolConversionError("compaction_trigger requires a compaction request.");
      }
      pushAnthropicMessage(messages, "user", responsesContentToAnthropic(item.content));
    } else {
      throw new ProtocolConversionError(`Unsupported Responses input item type: ${String(item.type)}.`);
    }
  }
  return { messages, system, tools };
}

function pushAnthropicMessage(
  messages: Array<Record<string, unknown>>,
  role: "user" | "assistant",
  content: unknown[]
): void {
  if (content.length === 0) {
    return;
  }
  const previous = messages.at(-1);
  if (previous?.role === role && Array.isArray(previous.content)) {
    previous.content.push(...content);
    return;
  }
  messages.push({ role, content });
}

function responsesContentToAnthropic(value: unknown, assistant = false): unknown[] {
  if (typeof value === "string") {
    return [{ type: "text", text: value }];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((block) => {
    if (!isRecord(block)) {
      throw new ProtocolConversionError("Responses content blocks must be objects.", 400);
    }
    if ((block.type === "input_text" || block.type === "output_text") && typeof block.text === "string") {
      return { type: "text", text: block.text };
    }
    if (assistant && block.type === "refusal" && typeof block.refusal === "string") {
      return { type: "text", text: block.refusal };
    }
    if (block.type === "input_image") {
      return responsesImageToAnthropic(block);
    }
    if (block.type === "input_file") {
      return responsesFileToAnthropic(block);
    }
    throw new ProtocolConversionError(`Unsupported Responses content block type: ${String(block.type)}.`);
  });
}

function responsesFileToAnthropic(block: Record<string, unknown>): Record<string, unknown> {
  const fileData = typeof block.file_data === "string" ? block.file_data : null;
  const fileUrl = typeof block.file_url === "string" ? block.file_url : null;
  const mediaType = typeof block.mime_type === "string" ? block.mime_type : "application/pdf";
  if (fileData) {
    const match = fileData.match(/^data:([^;,]+);base64,(.+)$/s);
    return {
      type: "document",
      source: { type: "base64", media_type: match?.[1] ?? mediaType, data: match?.[2] ?? fileData }
    };
  }
  if (fileUrl) {
    return { type: "document", source: { type: "url", url: fileUrl } };
  }
  throw new ProtocolConversionError("Responses input_file requires file_data or file_url.");
}

function responsesImageToAnthropic(block: Record<string, unknown>): Record<string, unknown> {
  if (typeof block.image_url !== "string") {
    throw new ProtocolConversionError("Responses input_image requires image_url.", 400);
  }
  const match = block.image_url.match(/^data:([^;,]+);base64,(.+)$/s);
  if (match) {
    return {
      type: "image",
      source: { type: "base64", media_type: match[1], data: match[2] }
    };
  }
  return { type: "image", source: { type: "url", url: block.image_url } };
}

function responsesToolsToAnthropic(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((tool) => {
    if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") {
      throw new ProtocolConversionError("Only function tools can be translated to Anthropic Messages.");
    }
    const translated: Record<string, unknown> = {
      name: tool.name,
      input_schema: isRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} }
    };
    if (typeof tool.strict === "boolean") translated.strict = tool.strict;
    if (typeof tool.description === "string") {
      translated.description = tool.description;
    }
    return translated;
  });
}

function responsesToolChoiceToAnthropic(value: unknown): Record<string, unknown> | null {
  if (value === "auto" || value === undefined) {
    return value === "auto" ? { type: "auto" } : null;
  }
  if (value === "none") {
    return { type: "none" };
  }
  if (value === "required") {
    return { type: "any" };
  }
  if (isRecord(value) && value.type === "function" && typeof value.name === "string") {
    return { type: "tool", name: value.name };
  }
  throw new ProtocolConversionError("Unsupported Responses tool_choice for Anthropic Messages.");
}

function responsesThinkingToAnthropic(value: unknown): { type: "enabled"; budget_tokens: number } | null {
  if (!isRecord(value)) {
    return null;
  }
  const effort = typeof value.effort === "string" ? value.effort : "";
  if (!effort || effort === "none") {
    return null;
  }
  const budgetByEffort: Record<string, number> = {
    // 1024 is Anthropic's floor for an enabled thinking budget, which is the
    // closest thing to OpenAI's `minimal`. Without this entry `minimal` fell to
    // the `?? 4096` default — the same budget as `medium` — and because
    // the uncapped default raises `max_tokens` to `budget + 1024`, a client
    // asking for the least reasoning was billed for a mid-tier request. `minimal`
    // is not in `PrimaryReasoningEffort`, so CompactGate's own config cannot emit
    // it, but a Codex-compatible client posting to /v1/responses can.
    minimal: 1024,
    low: 2048,
    medium: 4096,
    high: 8192,
    xhigh: 16384,
    max: 32768
  };
  return { type: "enabled", budget_tokens: budgetByEffort[effort] ?? 4096 };
}

export function anthropicRequestToResponses(
  rawBody: Buffer,
  options: { countTokens?: boolean; includeCompaction?: boolean } = {}
): Buffer {
  const body = parseProtocolRecord(rawBody);
  if (!body) {
    throw new ProtocolConversionError("Anthropic request body must be a JSON object.", 400);
  }
  return Buffer.from(JSON.stringify(anthropicRecordToResponses(body, options).request));
}

export function anthropicRecordToResponses(
  body: Record<string, unknown>,
  options: { countTokens?: boolean; includeCompaction?: boolean } = {}
) {
  if (typeof body.model !== "string" || body.model.trim().length === 0) {
    throw new ProtocolConversionError("Anthropic request requires a string model.", 400);
  }
  rejectUnsupportedAnthropicRequestFields(body);

  const inputGroups = anthropicMessagesToResponsesGroups(
    body.system,
    body.messages,
    options.includeCompaction === true
  );
  const translated: Record<string, unknown> = {
    model: body.model,
    input: inputGroups.flat()
  };
  const tools = anthropicToolsToResponses(body.tools);
  if (tools.length > 0) {
    translated.tools = tools;
  }
  const toolChoice = anthropicToolChoiceToResponses(body.tool_choice);
  if (toolChoice.choice !== null) {
    translated.tool_choice = toolChoice.choice;
  }
  if (toolChoice.disableParallel) {
    translated.parallel_tool_calls = false;
  }
  const temperature = finiteNumber(body.temperature);
  if (temperature !== null) {
    translated.temperature = temperature;
  }
  const topP = finiteNumber(body.top_p);
  if (topP !== null) {
    translated.top_p = topP;
  }
  const reasoning = anthropicThinkingConfigToResponses(body.thinking, body.output_config);
  if (reasoning) {
    translated.reasoning = reasoning;
  }
  const textFormat = anthropicOutputFormatToResponses(body.output_config);
  if (textFormat) {
    translated.text = { format: textFormat };
  }
  const metadata = anthropicMetadataToResponses(body.metadata);
  if (metadata) {
    translated.metadata = metadata;
  }
  if (body.service_tier != null) {
    if (body.service_tier !== "auto" && body.service_tier !== "standard_only") {
      throw new ProtocolConversionError("Anthropic service_tier cannot be translated to OpenAI.");
    }
    translated.service_tier = body.service_tier === "standard_only" ? "default" : "auto";
  }

  const countTokens = options.countTokens === true;
  if (!countTokens) {
    const maxTokens = positiveInteger(body.max_tokens);
    if (body.max_tokens != null && maxTokens === null) throw new ProtocolConversionError("Anthropic output token limit must be a positive integer.", 400);
    if (maxTokens !== null) {
      translated.max_output_tokens = maxTokens;
    }
    if (body.stream === true) {
      translated.stream = true;
    }
  }

  return { request: translated, inputGroups };
}

export function rejectUnsupportedAnthropicRequestFields(body: Record<string, unknown>): void {
  if (Object.hasOwn(body, "top_k")) {
    throw new ProtocolConversionError("Anthropic top_k cannot be translated to OpenAI Responses.");
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    throw new ProtocolConversionError("Anthropic stop_sequences cannot be translated to OpenAI Responses.");
  }
  for (const field of ["mcp_servers", "container"]) {
    if (Object.hasOwn(body, field)) {
      throw new ProtocolConversionError(`Anthropic ${field} cannot be translated to OpenAI Responses.`);
    }
  }
  // `context_management` is dropped rather than refused. It is a server-side
  // context-editing directive — Claude Code sends
  // `{edits:[{type:"clear_thinking_…",keep:"all"}]}` on nearly every turn — and an
  // OpenAI upstream does not edit context at all. Ignoring it costs input tokens
  // and leaves prior thinking visible to the model; refusing it made *every* real
  // Claude Code request fail with a 422 before the upstream was ever contacted.
  //
  // `output_config` is translated instead of refused (see the two helpers below),
  // but only for the keys whose meaning is known. An unrecognised key stays
  // fail-loud: `format` carries a schema the client is about to parse against, so
  // silently dropping a future sibling of it would corrupt the answer rather than
  // merely degrade it.
  if (isRecord(body.output_config)) {
    const unsupported = Object.keys(body.output_config)
      .find((key) => key !== "effort" && key !== "format");
    if (unsupported) {
      throw new ProtocolConversionError(
        `Anthropic output_config.${unsupported} cannot be translated to OpenAI Responses.`
      );
    }
  }
}

function anthropicMessagesToResponsesGroups(
  system: unknown,
  messages: unknown,
  includeCompaction: boolean
): unknown[][] {
  const groups: unknown[][] = [];
  const systemContent = anthropicSystemToResponsesContent(system);
  if (systemContent.length > 0) {
    groups.push([{ type: "message", role: "system", content: systemContent }]);
  }
  if (!Array.isArray(messages)) {
    throw new ProtocolConversionError("Anthropic messages must be an array.", 400);
  }

  // `system` is accepted inside `messages` because the `mid-conversation-system`
  // beta puts it there — Claude Code sends hook output as a positional system
  // message, and it has to stay at its position rather than be folded into the
  // top-level `system` field. Responses input takes a system message anywhere.
  let previousRole: string | undefined;
  for (const message of messages) {
    if (
      !isRecord(message) ||
      (message.role !== "user" && message.role !== "assistant" && message.role !== "system")
    ) {
      throw new ProtocolConversionError("Anthropic messages require user, assistant, or system roles.", 400);
    }
    // Anthropic combines consecutive user/assistant messages into one turn.
    if (message.role !== previousRole || message.role === "system") groups.push([]);
    appendAnthropicMessageToResponses(groups.at(-1)!, message.role, message.content, includeCompaction);
    previousRole = message.role;
  }
  return groups;
}

function anthropicSystemToResponsesContent(value: unknown): Array<Record<string, unknown>> {
  if (typeof value === "string") {
    return value.length > 0 ? [{ type: "input_text", text: value }] : [];
  }
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ProtocolConversionError("Anthropic system must be a string or text block array.", 400);
  }
  return value.map((block) => {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
      throw new ProtocolConversionError("Only Anthropic system text blocks can be translated.");
    }
    return { type: "input_text", text: block.text };
  });
}

function appendAnthropicMessageToResponses(
  input: unknown[],
  role: "user" | "assistant" | "system",
  content: unknown,
  includeCompaction: boolean
): void {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) {
    throw new ProtocolConversionError("Anthropic message content must be a string or block array.", 400);
  }
  let messageContent: Array<Record<string, unknown>> = [];
  const flushMessage = () => {
    if (messageContent.length === 0) {
      return;
    }
    input.push({ type: "message", role, content: messageContent });
    messageContent = [];
  };

  for (const block of blocks) {
    if (!isRecord(block) || typeof block.type !== "string") {
      throw new ProtocolConversionError("Anthropic content blocks must be objects.", 400);
    }
    if (block.type === "text" && typeof block.text === "string") {
      messageContent.push({
        type: role === "assistant" ? "output_text" : "input_text",
        text: block.text
      });
      continue;
    }
    if (block.type === "image") {
      if (role !== "user") {
        throw new ProtocolConversionError(`${role} image blocks cannot be translated to Responses input.`);
      }
      messageContent.push(anthropicImageToResponses(block));
      continue;
    }
    if (block.type === "document") {
      if (role !== "user") {
        throw new ProtocolConversionError(`${role} document blocks cannot be translated to Responses input.`);
      }
      messageContent.push(...anthropicDocumentToResponses(block));
      continue;
    }

    flushMessage();
    if (block.type === "tool_use") {
      if (role !== "assistant" || typeof block.id !== "string" || typeof block.name !== "string") {
        throw new ProtocolConversionError("Anthropic tool_use requires an assistant role, id, and name.", 400);
      }
      input.push({
        type: "function_call",
        call_id: block.id,
        name: block.name,
        arguments: serializeAnthropicToolInput(block.input, 400)
      });
    } else if (block.type === "tool_result") {
      if (role !== "user" || typeof block.tool_use_id !== "string") {
        throw new ProtocolConversionError("Anthropic tool_result requires a user role and tool_use_id.", 400);
      }
      input.push({
        type: "function_call_output",
        call_id: block.tool_use_id,
        output: anthropicToolResultToResponses(block.content, block.is_error === true)
      });
    } else if (block.type === "thinking") {
      if (role !== "assistant") {
        throw new ProtocolConversionError("Anthropic thinking blocks require an assistant role.", 400);
      }
      input.push(anthropicThinkingBlockToResponses(block.signature, block.thinking));
    } else if (block.type === "redacted_thinking") {
      if (role !== "assistant") {
        throw new ProtocolConversionError("Anthropic redacted_thinking blocks require an assistant role.", 400);
      }
      input.push(anthropicThinkingBlockToResponses(block.data, null));
    } else if (block.type === "compaction" && typeof block.content === "string") {
      if (role !== "assistant") {
        throw new ProtocolConversionError("Anthropic compaction blocks require an assistant role.", 400);
      }
      input.push(includeCompaction
        ? {
            type: "compaction",
            encrypted_content: encodeCompactGateCompactionSummary(block.content)
          }
        : {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: block.content }]
          });
    } else {
      throw new ProtocolConversionError(`Unsupported Anthropic content block type: ${block.type}.`);
    }
  }
  flushMessage();
}

function anthropicImageToResponses(block: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(block.source) || typeof block.source.type !== "string") {
    throw new ProtocolConversionError("Anthropic image source is required.", 400);
  }
  if (
    block.source.type === "base64" &&
    typeof block.source.media_type === "string" &&
    typeof block.source.data === "string"
  ) {
    return {
      type: "input_image",
      image_url: `data:${block.source.media_type};base64,${block.source.data}`
    };
  }
  if (block.source.type === "url" && typeof block.source.url === "string") {
    return { type: "input_image", image_url: block.source.url };
  }
  throw new ProtocolConversionError("Unsupported Anthropic image source.");
}

function anthropicDocumentToResponses(block: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!isRecord(block.source) || typeof block.source.type !== "string") {
    throw new ProtocolConversionError("Anthropic document source is required.", 400);
  }
  if (block.context != null && typeof block.context !== "string") {
    throw new ProtocolConversionError("Anthropic document context must be text.", 400);
  }
  const context = block.context ? [{ type: "input_text", text: block.context }] : [];
  if (
    block.source.type === "base64" &&
    typeof block.source.media_type === "string" &&
    typeof block.source.data === "string"
  ) {
    return [{
      type: "input_file",
      file_data: `data:${block.source.media_type};base64,${block.source.data}`,
      mime_type: block.source.media_type
    }, ...context];
  }
  if (block.source.type === "url" && typeof block.source.url === "string") {
    return [{ type: "input_file", file_url: block.source.url }, ...context];
  }
  throw new ProtocolConversionError("Unsupported Anthropic document source.");
}

function anthropicToolResultToResponses(content: unknown, isError: boolean): unknown {
  if (typeof content === "string") {
    return isError ? `[tool_error]\n${content}` : content;
  }
  if (!Array.isArray(content)) {
    return isError ? "[tool_error]" : "";
  }
  const output = content.flatMap<Record<string, unknown>>((block) => {
    if (!isRecord(block)) {
      throw new ProtocolConversionError("Anthropic tool_result blocks must be objects.", 400);
    }
    if (block.type === "text" && typeof block.text === "string") {
      return { type: "input_text", text: block.text };
    }
    if (block.type === "image") {
      return anthropicImageToResponses(block);
    }
    if (block.type === "document") {
      return anthropicDocumentToResponses(block);
    }
    throw new ProtocolConversionError(`Unsupported Anthropic tool_result block type: ${String(block.type)}.`);
  });
  return isError
    ? [{ type: "input_text", text: "[tool_error]" }, ...output]
    : output;
}

function anthropicThinkingBlockToResponses(stateValue: unknown, thinking: unknown): Record<string, unknown> {
  const state = decodeCompactGateState(stateValue);
  if (state?.kind !== "openai_reasoning") {
    throw new ProtocolConversionError("Opaque thinking state was not created by CompactGate.");
  }
  const summary = typeof thinking === "string" && thinking.length > 0
    ? thinking
    : typeof state.summary === "string"
      ? state.summary
      : "";
  const reasoning: Record<string, unknown> = {
    type: "reasoning",
    summary: summary ? [{ type: "summary_text", text: summary }] : []
  };
  if (Array.isArray(state.content)) {
    reasoning.summary = typeof state.summary === "string" && state.summary
      ? [{ type: "summary_text", text: state.summary }] : [];
    reasoning.content = state.content;
  }
  if (typeof state.encrypted_content === "string" && state.encrypted_content.length > 0) {
    reasoning.encrypted_content = state.encrypted_content;
  }
  return reasoning;
}

function anthropicToolsToResponses(value: unknown): unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ProtocolConversionError("Anthropic tools must be an array.", 400);
  }
  return value.map((tool) => {
    if (
      !isRecord(tool) ||
      (tool.type !== undefined && tool.type !== "custom") ||
      typeof tool.name !== "string" ||
      !isRecord(tool.input_schema)
    ) {
      throw new ProtocolConversionError("Only Anthropic client tools can be translated to Responses.");
    }
    const translated: Record<string, unknown> = {
      type: "function",
      name: tool.name,
      parameters: tool.input_schema
    };
    if (typeof tool.strict === "boolean") translated.strict = tool.strict;
    if (typeof tool.description === "string") {
      translated.description = tool.description;
    }
    return translated;
  });
}

function anthropicToolChoiceToResponses(value: unknown): {
  choice: unknown;
  disableParallel: boolean;
} {
  if (value === undefined) {
    return { choice: null, disableParallel: false };
  }
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new ProtocolConversionError("Anthropic tool_choice must be an object.", 400);
  }
  const disableParallel = value.disable_parallel_tool_use === true;
  if (value.type === "auto" || value.type === "none") {
    return { choice: value.type, disableParallel };
  }
  if (value.type === "any") {
    return { choice: "required", disableParallel };
  }
  if (value.type === "tool" && typeof value.name === "string") {
    return { choice: { type: "function", name: value.name }, disableParallel };
  }
  throw new ProtocolConversionError("Unsupported Anthropic tool_choice for Responses.");
}

function anthropicThinkingConfigToResponses(
  value: unknown,
  outputConfig: unknown
): Record<string, unknown> | null {
  if (!isRecord(value)) {
    const effort = anthropicEffortToResponses(outputConfig);
    return effort ? { effort } : null;
  }
  if (value.type === "disabled") {
    return null;
  }
  if (value.type === "adaptive") {
    // The adaptive dialect carries no token count — the level lives in
    // `output_config.effort`, which is where every current Claude Code request
    // puts it. Hardcoding "high" silently discarded max/medium/low/minimal.
    return { effort: anthropicEffortToResponses(outputConfig) ?? "high", summary: "auto" };
  }
  if (value.type !== "enabled") {
    throw new ProtocolConversionError("Unsupported Anthropic thinking configuration.");
  }
  const budget = positiveInteger(value.budget_tokens) ?? 4096;
  const effort = budget <= 2048 ? "low" : budget <= 4096 ? "medium" : budget <= 8192 ? "high" : "xhigh";
  return { effort, summary: "auto" };
}

/** Anthropic's top tier has no Responses counterpart under the same name. */

function anthropicEffortToResponses(outputConfig: unknown): string | null {
  const effort = isRecord(outputConfig) ? readTrimmedText(outputConfig.effort)?.toLowerCase() : null;
  if (!effort) {
    return null;
  }
  return effort === "max" ? "xhigh" : effort;
}

/**
 * Anthropic's structured-output constraint. Claude Code uses it for the calls
 * whose answer it immediately parses (naming a session, picking a branch), so
 * this one cannot be dropped the way `context_management` can: handing back
 * free-form prose where the caller is about to `JSON.parse` turns a degraded
 * answer into a broken one. Responses requires the schema to be named and
 * Anthropic does not name it, so supply one.
 */

function anthropicOutputFormatToResponses(value: unknown): Record<string, unknown> | null {
  const format = isRecord(value) ? value.format : null;
  if (!isRecord(format)) {
    return null;
  }
  if (format.type !== "json_schema" || !isRecord(format.schema)) {
    throw new ProtocolConversionError(
      `Anthropic output_config.format type ${String(format.type)} cannot be translated to OpenAI Responses.`
    );
  }
  return {
    type: "json_schema",
    name: readTrimmedText(format.name) ?? "response",
    schema: format.schema,
    strict: true
  };
}

function anthropicMetadataToResponses(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) {
    return null;
  }
  const metadata = Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string | number | boolean] =>
        typeof entry[1] === "string" || typeof entry[1] === "number" || typeof entry[1] === "boolean"
      )
      .map(([name, item]) => [name, String(item)])
  );
  return Object.keys(metadata).length > 0 ? metadata : null;
}
