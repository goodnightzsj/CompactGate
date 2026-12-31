import type { IncomingHttpHeaders } from "node:http";
import type { RequestResultCategory, StreamOutcome } from "../shared/types.js";
import { isRecord } from "./http-utils.js";
import { conversationResourceId, responseResourceId } from "./primary-failover-context.js";
import { classifyAccountFailure } from "./provider-state-errors.js";
import { parseJsonRecord } from "./usage-utils.js";

export interface RequestResultClassificationInput {
  status: number;
  errorSummary?: string | null;
  streamOutcome?: StreamOutcome | null;
  accountFailure?: "auth" | "quota" | null;
  responseBody?: Buffer | null;
  responseHeaders?: IncomingHttpHeaders;
  endpoint?: string | null;
  method?: string;
  model?: string | null;
  /**
   * How unmatched 4xx responses (not auth/quota/rate-limit/model/400/422/408)
   * are classified. Codex treats an unexplained 404/4xx as transient; the
   * Claude pool has always treated it as a request-shape verdict.
   */
  unmatchedClientError?: "transient" | "request_shape";
}

/** Single owner of the semantic result taxonomy shared by both pools and logs. */
export function classifyRequestResult(input: RequestResultClassificationInput): RequestResultCategory {
  const summary = input.errorSummary?.toLowerCase() ?? "";

  // Explicit transport ownership wins over text from an upstream error body.
  if (
    input.streamOutcome === "client_cancel" ||
    input.streamOutcome === "client_cancel_after_terminal" ||
    (input.streamOutcome == null && isClientCancelSummary(summary))
  ) {
    return "client_cancel";
  }

  const failed = Boolean(input.errorSummary || input.accountFailure) ||
    (input.streamOutcome != null && input.streamOutcome !== "success");
  if (input.status >= 200 && input.status < 300 && !failed) {
    return "success";
  }

  if (input.status === 400 || input.status === 404) {
    const requestFailure = classifyModelFailure(input, summary, input.model ?? null);
    if (requestFailure) return requestFailure;
  }

  if (input.status === 400 || input.status === 422) {
    return "request_shape";
  }

  if (input.status === 429) {
    return "rate_limit";
  }

  const body = input.responseBody && parseJsonRecord(input.responseBody, input.responseHeaders);
  const error = isRecord(body?.error) ? body.error : body;
  const accountFailure = input.accountFailure ??
    classifyAccountFailure(error?.message ?? summary, [error?.code, error?.type, body?.code, body?.type]);
  if (input.status === 401 || accountFailure === "auth") {
    return "auth";
  }

  if (input.status === 402 || input.status === 403 || accountFailure === "quota") {
    return "quota";
  }

  if (input.status === 404 && (responseResourceId(input.endpoint ?? null, input.method ?? "POST") || conversationResourceId(input))) {
    return "request_shape";
  }

  if (input.status >= 400 && input.status < 500 && input.status !== 408) {
    return input.unmatchedClientError === "request_shape" ? "request_shape" : "transient";
  }

  return "transient";
}

function isClientCancelSummary(summary: string): boolean {
  return (
    summary.includes("client disconnected before upstream response completed") ||
    summary.includes("client canceled") ||
    summary.includes("client cancelled")
  );
}

function classifyModelFailure(
  input: RequestResultClassificationInput,
  summary: string,
  targetModel: string | null
): "request_shape" | "model_incompatible" | null {
  const body = input.responseBody && parseJsonRecord(input.responseBody, input.responseHeaders);
  const error = isRecord(body?.error) ? body.error : body;
  const code = typeof error?.code === "string" ? error.code.trim().toLowerCase() : null;
  const param = typeof error?.param === "string" ? error.param.trim().toLowerCase() : null;
  if (param && param !== "model" || code && /^(?:unsupported|unknown|invalid|missing|required)_parameter$/.test(code)) return "request_shape";
  if (code && /^(?:model_(?:not_found|not_supported|unavailable|unsupported|not_available)|(?:unknown|unsupported)_model)$/.test(code)) return "model_incompatible";
  // A parameter may be unsupported *with* a model; only a verdict about the model cools it.
  const message = summary.replace(/^upstream returned http (?:400|404):\s*/, "");
  if (/^(?:(?:the|this|requested|unknown|unsupported) )?model (?:parameters?|arguments?|options?|fields?|features?)\b/.test(message)) return "request_shape";
  const bareModel = /^(?:unknown|unsupported) model\s+([\w./:-]+?)[.!]?$/.exec(message)?.[1];
  if (bareModel && (param === "model" || (targetModel ? bareModel === targetModel.toLowerCase() : /[\d./:-]/.test(bareModel)))) {
    return "model_incompatible";
  }
  return /^(?:(?:the|this|requested) )?model(?:\s+['"`]?[\w./:-]+['"`]?)?\s+(?:(?:is|was)\s+)?(?:not found|does not exist|unavailable|unsupported|not supported)\b/.test(message) ||
    /^(?:unknown|unsupported) model(?:$|\s*[:.(]|\s+['"`]|\s+(?:for|on) (?:this|the) endpoint\b)/.test(message)
    ? "model_incompatible" : null;
}
