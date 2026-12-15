import { expect, it } from "vitest";
import { postJson, startApp, startJsonUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

for (const route of ["response", "remote_v1", "remote_v2"]) {
  it.each([
    { status: "failed", diagnostic: {}, message: "Upstream response ended with failed." },
    { status: "incomplete", diagnostic: {}, message: "Upstream response ended with incomplete." },
    { status: "failed", diagnostic: { message: "Synthetic failure" }, message: "Synthetic failure" },
    { status: "incomplete", diagnostic: { incomplete_details: { reason: "max_output_tokens" } }, message: "max_output_tokens" }
  ])(`preserves explicit Anthropic JSON $status and diagnostics for ${route}`, async ({ status, diagnostic, message }) => {
    const upstream = await startJsonUpstream({ type: "message", id: "msg_fixture", status, ...diagnostic,
      content: [{ type: "text", text: "Partial answer" }, { type: "compaction", content: "Partial history" }] });
    const app = await startApp(upstream.url, undefined, {
      primary: { upstream_protocol: "anthropic_messages" }, compact: { upstream_mode: "primary" }
    });
    const response = await postJson(app.url, route === "remote_v1" ? "/v1/responses/compact" : "/v1/responses", {
      model: "synthetic", input: route === "remote_v2"
        ? [{ type: "compaction_trigger", content: [{ type: "input_text", text: "Synthetic context." }] }] : "Hello"
    });
    const body = await response.json();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    expect(response.status).toBe(200);
    expect(log.error_summary).toBe(message);
    expect(body.error).toEqual({ message, type: "upstream_error", code: null });
    expect(body.status).not.toBe("completed");
    expect(body.output).toBeUndefined();
  });
}

for (const compact of [false, true]) {
  it.each([undefined, null, { type: "api_error", message: "Synthetic generation failed" },
    "Synthetic generation failed", "", false])(
    `preserves non-null Anthropic JSON errors (compact=${compact} error=%j)`, async error => {
      const upstream = await startJsonUpstream({ type: "message", id: "msg_fixture", model: "synthetic",
        role: "assistant", stop_reason: "end_turn", error,
        content: [compact ? { type: "compaction", content: "Partial history" } : { type: "text", text: "Partial answer" }] });
      const app = await startApp(upstream.url, undefined, {
        primary: { upstream_protocol: "anthropic_messages" }, compact: { upstream_mode: "primary" }
      });
      const response = await postJson(app.url, compact ? "/v1/responses/compact" : "/v1/responses", {
        model: "synthetic", input: "Hello"
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
      if (error == null) {
        expect(body.error).toBeFalsy();
        expect(body.output).toHaveLength(1);
        expect(log.error_summary).toBeNull();
      } else {
        expect(log.error_summary).not.toBeNull();
        expect(body.error).toMatchObject({ type: typeof error === "object" ? "api_error" : "upstream_error" });
        if (typeof error === "string") expect(body.error.message).toBe(error);
        if (typeof error === "object") expect(body.error.message).toBe(error.message);
        expect(body.status).not.toBe("completed");
        expect(body.output).toBeUndefined();
      }
    });

  it.each([200, 429])(`preserves typed Anthropic errors and HTTP status (compact=${compact}, HTTP %i)`, async status => {
    const error = { type: "rate_limit_error", message: "Synthetic rate limit" };
    const upstream = await startJsonUpstream({ type: "error", error }, status);
    const app = await startApp(upstream.url, undefined, {
      primary: { upstream_protocol: "anthropic_messages" }, compact: { upstream_mode: "primary" }
    });
    const response = await postJson(app.url, compact ? "/v1/responses/compact" : "/v1/responses", {
      model: "synthetic", input: "Hello"
    });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { ...error, code: "rate_limit_error" } });
  });
}
