// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestLogEntry } from "../src/shared/types.js";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { buildLogDiagnosticsBundle, serializeLogDiagnostics } from "../src/ui/logs/log-diagnostics.js";

function entry(overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    time: "2026-12-27T00:00:00.000Z",
    completed_at: "2026-12-27T00:00:01.000Z",
    route: "primary",
    method: "POST",
    path: "/v1/responses",
    endpoint: "/responses",
    request_type: "stream",
    reasoning_effort: null,
    request_summary: null,
    incoming_request_body: null,
    upstream_request_body: null,
    upstream_response_body: null,
    client_response_body: null,
    body_status: "none",
    compact_response_normalized: false,
    compact_response_normalize_reason: null,
    compact_response_synthetic_source: null,
    source_model: "gpt-test",
    target_model: "gpt-test",
    response_model: "gpt-test",
    status: 200,
    duration_ms: 12,
    first_token_ms: 3,
    input_tokens: 100,
    output_tokens: 50,
    cached_input_tokens: null,
    cached_output_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
    reasoning_tokens: null,
    additive_cached_input_tokens: false,
    additive_cached_output_tokens: false,
    total_tokens: 150,
    upstream_host: "upstream.example",
    user_agent: null,
    key_name: null,
    request_id: "request-id",
    error_summary: null,
    capture_path: null,
    capture_status: "none",
    ...overrides
  };
}

afterEach(() => {
  document.body.replaceChildren();
  delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
});

describe("log diagnostics bundle", () => {
  it("whitelists identifiers and decisions while dropping bodies, labels, headers and free-form errors", () => {
    const sample = entry({
      incoming_request_body: "secret-body-marker",
      upstream_request_body: "upstream-body-marker",
      upstream_response_body: "response-body-marker",
      client_response_body: "client-body-marker",
      error_summary: "upstream free text marker",
      request_summary: "summary marker",
      user_agent: "sensitive-agent/1.0",
      key_name: "my-key-label",
      capture_path: "/tmp/capture.json",
      decision_trace: {
        version: 1,
        dropped_events: 0,
        events: [{ seq: 1, at_ms: 0, stage: "route", outcome: "route_classified", summary: "路由 primary" }]
      }
    });
    const bundle = buildLogDiagnosticsBundle(sample, new Date("2026-12-27T00:00:00.000Z"));
    expect(bundle.version).toBe(1);
    expect(bundle.generated_at).toBe("2026-12-27T00:00:00.000Z");
    expect(bundle.request.request_id).toBe("request-id");
    expect(bundle.decision_trace?.events[0].summary).toBe("路由 primary");
    expect(bundle.usage).toMatchObject({ input_tokens: 100, output_tokens: 50, total_tokens: 150 });
    expect(bundle.models).toMatchObject({ source: "gpt-test", target: "gpt-test" });
    const serialized = serializeLogDiagnostics(sample);
    for (const marker of [
      "secret-body-marker", "upstream-body-marker", "response-body-marker", "client-body-marker",
      "upstream free text marker", "summary marker", "sensitive-agent", "my-key-label", "/tmp/capture.json"
    ]) {
      expect(serialized).not.toContain(marker);
    }
  });

  it("includes compaction and recovery diagnostics only as structured fields", () => {
    const bundle = buildLogDiagnosticsBundle(entry({
      compaction_mode: "remote_v1",
      compact_response_normalized: true,
      compaction_diagnostics: {
        implementation: "remote_v1",
        request_item_count: 2,
        request_trigger_count: 1,
        response_item_count: 1
      },
      web_search_recovery: {
        reason: "unsupported",
        native_status: 400,
        providers: ["mysearch"],
        searches: 1,
        model_rounds: 2,
        outcome: "success"
      }
    }));
    expect(bundle.compaction).toMatchObject({ normalized: true, diagnostics: { response_item_count: 1 } });
    expect(bundle.web_search_recovery?.outcome).toBe("success");
    expect(buildLogDiagnosticsBundle(entry()).compaction).toBeNull();
  });
});

describe("diagnostics copy button", () => {
  it("copies the whitelisted bundle from the detail panel", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogDetailPanel entry={entry({ incoming_request_body: "body-marker" })} onCollapse={() => {}} />
      ));
      const button = container.querySelector<HTMLButtonElement>(".log-detail-copy-diagnostics");
      expect(button).not.toBeNull();
      await act(async () => {
        button!.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledOnce();
      const payload = writeText.mock.calls[0][0] as string;
      expect(payload).not.toContain("body-marker");
      expect(JSON.parse(payload)).toMatchObject({ version: 1, request: { request_id: "request-id" } });
      expect(button!.textContent).toContain("已复制");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
