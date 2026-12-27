/**
 * Request conversions between Responses and Anthropic payloads. The two
 * directions live in separate modules; this file keeps the historical import
 * path for callers and the protocol-conversion barrel.
 */
export {
  responsesRequestToAnthropic,
  responsesCompactRequestToAnthropic
} from "./protocol-conversion-requests-to-anthropic.js";
export {
  anthropicRequestToResponses,
  anthropicRecordToResponses,
  rejectUnsupportedAnthropicRequestFields
} from "./protocol-conversion-requests-from-anthropic.js";
