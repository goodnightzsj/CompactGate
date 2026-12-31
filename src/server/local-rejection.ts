/**
 * Local-rejection responses shared by the three proxy flows (OpenAI primary,
 * OpenAI compact, Claude). Every local gate — admission, local rate limit,
 * model access, unsupported protocol, unrecoverable provider state — answers
 * with the same shape: `Retry-After` when the rejection is retryable, and a
 * structured `{ type, code, message }` error object instead of a bare string.
 * Before this module each proxy carried its own copy of the instanceof chain.
 */
import { AdmissionError } from "./admission-queue.js";
import { ConfigError } from "./config.js";
import { RequestBodyTooLargeError } from "./http-utils.js";
import { KeyRateLimitError } from "./rate-limit.js";
import { ModelAccessDeniedError } from "./model-access.js";
import { ProtocolConversionError, UnsupportedClientProtocolError } from "./protocol-conversion.js";
import { ProviderStateRecoveryUnavailableError } from "./provider-state-portability.js";

/** `Retry-After` header value for a local rejection, or null when none applies. */
export function localRejectionRetryAfter(error: unknown): string | null {
  if (error instanceof AdmissionError) {
    return error.code === "admission_closed" ? "5" : "1";
  }
  if (error instanceof KeyRateLimitError) {
    return String(error.retryAfterSeconds);
  }
  return null;
}

/** Structured `error` field for a local rejection; the plain summary otherwise. */
export function localRejectionError(error: unknown, errorSummary: string): unknown {
  if (error instanceof ProviderStateRecoveryUnavailableError) {
    return { type: "invalid_request_error", code: error.code, message: errorSummary };
  }
  if (error instanceof AdmissionError || error instanceof KeyRateLimitError) {
    return { type: error.type, code: error.code, message: errorSummary };
  }
  if (error instanceof ModelAccessDeniedError) {
    return { type: "invalid_request_error", code: error.code, message: errorSummary };
  }
  if (error instanceof UnsupportedClientProtocolError) {
    return { type: "invalid_request_error", code: "unsupported_protocol", message: errorSummary };
  }
  return errorSummary;
}

/**
 * HTTP status for the error classes every proxy flow maps the same way; null
 * when the flow keeps its own fallback (502, 400, flow-specific classes).
 */
export function localRejectionStatus(error: unknown): number | null {
  if (error instanceof ConfigError) return error.status ?? 400;
  if (error instanceof ProtocolConversionError) return error.status;
  if (error instanceof RequestBodyTooLargeError) return 413;
  return null;
}
