import { describe, expect, it } from "vitest";
import { requestResultCategoryLabel } from "../src/shared/result-category.js";
import { classifyRequestResult } from "../src/server/result-category.js";

describe("shared request result category", () => {
  it("classifies the unified taxonomy from status, outcome and error evidence", () => {
    expect(classifyRequestResult({ status: 200, streamOutcome: "success" })).toBe("success");
    expect(classifyRequestResult({ status: 502, streamOutcome: "client_cancel" })).toBe("client_cancel");
    expect(classifyRequestResult({ status: 502, errorSummary: "Client disconnected before upstream response completed." })).toBe("client_cancel");
    expect(classifyRequestResult({ status: 401, errorSummary: "invalid api key" })).toBe("auth");
    expect(classifyRequestResult({ status: 403, errorSummary: "insufficient balance" })).toBe("quota");
    expect(classifyRequestResult({ status: 429, errorSummary: "rate limit" })).toBe("rate_limit");
    expect(classifyRequestResult({ status: 422, errorSummary: "invalid request body" })).toBe("request_shape");
    expect(classifyRequestResult({ status: 502, errorSummary: "socket hang up" })).toBe("transient");
    expect(classifyRequestResult({ status: 200, streamOutcome: "upstream_stream_error" })).toBe("transient");
  });

  it("maps local model policy denials and model failures to model_incompatible", () => {
    const body = Buffer.from(JSON.stringify({
      error: { type: "invalid_request_error", code: "model_not_available", message: "Model \"gpt-denied\" is not allowed." }
    }));
    expect(classifyRequestResult({
      status: 400,
      errorSummary: "Model \"gpt-denied\" is not allowed.",
      responseBody: body,
      responseHeaders: { "content-type": "application/json" }
    })).toBe("model_incompatible");
    const modelNotFound = Buffer.from(JSON.stringify({
      error: { type: "invalid_request_error", code: "model_not_found", message: "model gpt-missing not found" }
    }));
    expect(classifyRequestResult({
      status: 404,
      errorSummary: "Upstream returned HTTP 404: model gpt-missing not found.",
      responseBody: modelNotFound,
      responseHeaders: { "content-type": "application/json" }
    })).toBe("model_incompatible");
  });

  it("keeps unmatched client-error handling policy explicit per pool", () => {
    expect(classifyRequestResult({ status: 404, errorSummary: "Not found" })).toBe("transient");
    expect(classifyRequestResult({ status: 404, errorSummary: "Not found", unmatchedClientError: "request_shape" })).toBe("request_shape");
    expect(classifyRequestResult({ status: 408, errorSummary: "Request timeout", unmatchedClientError: "request_shape" })).toBe("transient");
    expect(classifyRequestResult({ status: 405, errorSummary: "Method not allowed", unmatchedClientError: "request_shape" })).toBe("request_shape");
  });

  it("provides labels and rejects unknown stored values", () => {
    expect(requestResultCategoryLabel("rate_limit")).toBe("限流");
    expect(requestResultCategoryLabel(null)).toBe("未记录类别");
    expect(requestResultCategoryLabel("bogus" as never)).toBe("未记录类别");
  });
});
