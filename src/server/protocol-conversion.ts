/**
 * Public protocol-conversion facade. Implementations are split into:
 * - `protocol-conversion-shared.ts`: errors, state codecs, usage/error mapping, tool helpers
 * - `protocol-conversion-requests.ts`: client request → upstream request conversions
 * - `protocol-conversion-responses.ts`: upstream response → client response conversions
 */
export {
  ProtocolConversionError,
  UnsupportedClientProtocolError,
  encodeCompactGateState,
  decodeCompactGateState,
  encodeCompactGateCompactionSummary,
  decodeCompactGateCompactionSummary,
  anthropicIncompleteDetails,
  openAiErrorToAnthropic,
  openAiMessageFailure,
  openAiUsageToAnthropic,
  usageMetricsToAnthropic,
  openAiStopReason,
  anthropicErrorToOpenAi,
  anthropicUsageToResponses,
  usageMetricsToResponses,
  chatUsageToResponses,
  serializeAnthropicToolInput,
  parseToolArguments
} from "./protocol-conversion-shared.js";
export {
  responsesRequestToAnthropic,
  responsesCompactRequestToAnthropic,
  anthropicRequestToResponses
} from "./protocol-conversion-requests-anthropic.js";
export {
  responsesRequestToChat,
  responsesRemoteV2CompactionToChat,
  assertChatSupportsTokenCount,
  anthropicRequestToChat
} from "./protocol-conversion-requests-chat.js";
export {
  anthropicMessageToResponses,
  anthropicMessageToResponsesCompaction,
  chatCompletionToResponses,
  chatCompletionToResponsesCompaction,
  chatCompletionToAnthropic,
  openAiResponseToAnthropic,
  openAiInputTokensToAnthropic,
  openAiReasoningToAnthropic
} from "./protocol-conversion-responses.js";
