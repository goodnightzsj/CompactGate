import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { AdmissionError } from "../src/server/admission-queue.js";
import { ConfigError } from "../src/server/config.js";
import { RequestBodyTooLargeError } from "../src/server/http-utils.js";
import { localRejectionStatus } from "../src/server/local-rejection.js";
import { createOpenAiProxyTransactionState, sendLocalRejection } from "../src/server/openai-proxy-transaction.js";
import { ProtocolConversionError, UnsupportedClientProtocolError } from "../src/server/protocol-conversion.js";
import { KeyRateLimitError } from "../src/server/rate-limit.js";

function fakeResponse(headersSent = false) {
  const headers = new Map<string, string | number | string[]>();
  return {
    headersSent,
    statusCode: 200,
    ended: undefined as Buffer | undefined,
    destroyedWith: undefined as Error | undefined,
    setHeader(name: string, value: string | number | string[]) {
      headers.set(name.toLowerCase(), value);
    },
    getHeaders() {
      return Object.fromEntries(headers);
    },
    end(body?: Buffer) {
      this.ended = body;
    },
    destroy(error?: Error) {
      this.destroyedWith = error;
    },
    header(name: string) {
      return headers.get(name.toLowerCase());
    }
  };
}

describe("local rejection responses", () => {
  it("maps the status classes every proxy flow shares", () => {
    expect(localRejectionStatus(new ConfigError("bad", 409))).toBe(409);
    expect(localRejectionStatus(new ConfigError("bad"))).toBe(400);
    expect(localRejectionStatus(new ProtocolConversionError("bad"))).toBe(422);
    expect(localRejectionStatus(new UnsupportedClientProtocolError("bad"))).toBe(400);
    expect(localRejectionStatus(new RequestBodyTooLargeError())).toBe(413);
    expect(localRejectionStatus(new AdmissionError("admission_timeout", "full"))).toBe(429);
    expect(localRejectionStatus(new AdmissionError("admission_closed", "closed"))).toBe(503);
    expect(localRejectionStatus(new Error("other"))).toBeNull();
  });

  it("answers local failures with retry-after and structured errors", () => {
    const state = createOpenAiProxyTransactionState();
    state.status = 429;
    state.errorSummary = "admission queue full";
    const res = fakeResponse();
    sendLocalRejection(state, res as unknown as ServerResponse, new AdmissionError("admission_queue_full", "full"), "req-1");
    expect(res.header("retry-after")).toBe("1");
    expect(JSON.parse(String(res.ended))).toEqual({
      error: { type: "rate_limit_error", code: "admission_queue_full", message: "admission queue full" },
      request_id: "req-1"
    });
    expect(state.clientResponseStatus).toBe(429);
    expect(state.clientResponseBody?.equals(res.ended!)).toBe(true);

    const closed = fakeResponse();
    sendLocalRejection(state, closed as unknown as ServerResponse, new AdmissionError("admission_closed", "closed"), "req-2");
    expect(closed.header("retry-after")).toBe("5");

    const limited = fakeResponse();
    sendLocalRejection(state, limited as unknown as ServerResponse,
      new KeyRateLimitError("k1", { max_requests: 1, window_ms: 1_000 }, 2_500), "req-3");
    expect(limited.header("retry-after")).toBe("3");
  });

  it("tears down the stream when headers were already sent", () => {
    const state = createOpenAiProxyTransactionState();
    state.errorSummary = "boom";
    const res = fakeResponse(true);
    const failure = new Error("late");
    sendLocalRejection(state, res as unknown as ServerResponse, failure, "req-4");
    expect(res.destroyedWith).toBe(failure);
    const stringy = fakeResponse(true);
    sendLocalRejection(state, stringy as unknown as ServerResponse, "not-an-error", "req-5");
    expect(stringy.destroyedWith?.message).toBe("boom");
  });
});
