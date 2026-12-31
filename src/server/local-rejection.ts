/**
 * Local-rejection responses shared by the three proxy flows (OpenAI primary,
 * OpenAI compact, Claude). Every local gate — admission, local rate limit,
 * model access, unsupported protocol, unrecoverable provider state — answers
 * with the same shape: `Retry-After` when the rejection is retryable, and a
 * structured `{ type, code, message }` error object instead of a bare string.
 * Before this module each proxy carried its own copy of the instanceof chain.
 */
import { AdmissionError } from "./admission-queue.js";
import { KeyRateLimitError } from "./rate-limit.js";
import { ModelAccessDeniedError } from "./model-access.js";
import { UnsupportedClientProtocolError } from "./protocol-conversion.js";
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
