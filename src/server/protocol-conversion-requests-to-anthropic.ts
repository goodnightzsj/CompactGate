import { isRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import {
  ProtocolConversionError,
  decodeCompactGateState,
  decodeCompactGateCompactionSummary,
  parseToolArguments,
  toolOutputText,
  positiveInteger,
  finiteNumber,
  hasCompactionTrigger,
  responsesSystem,
  rejectResponsesBackground
} from "./protocol-conversion-shared.js";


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

