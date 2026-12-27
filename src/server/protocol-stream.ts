/**
 * Public stream-conversion facade. Implementations are split by protocol
 * direction so each converter can be read and tested on its own:
 * - `protocol-stream-anthropic.ts`: Anthropic Messages → OpenAI Responses
 * - `protocol-stream-responses-to-anthropic.ts`: Responses → Anthropic Messages
 * - `protocol-stream-chat.ts`: Chat Completions ↔ Responses/Anthropic, passthrough repair
 * - `protocol-stream-shared.ts`: SSE framing and buffered-transform primitives
 */
export {
  createAnthropicToResponsesStream,
  createAnthropicToResponsesResponseTransform,
  createAnthropicToResponsesCompactionStream,
  createAnthropicToResponsesCompactionResponseTransform
} from "./protocol-stream-anthropic.js";
export {
  createResponsesToAnthropicStream,
  createResponsesToAnthropicResponseTransform,
  createOpenAiInputTokensToAnthropicResponseTransform
} from "./protocol-stream-responses-to-anthropic.js";
export {
  createChatToResponsesStream,
  createChatToResponsesResponseTransform,
  createChatToResponsesCompactionResponseTransform,
  createChatToAnthropicResponseTransform,
  createAnthropicPassthroughResponseTransform
} from "./protocol-stream-chat.js";
