// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestLogEntry } from "../src/shared/types.js";
import { buildLogCurlCommand } from "../src/ui/logs/log-curl.js";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";

function entry(overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: "curl-1",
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
    source_model: "synthetic",
    target_model: "synthetic",
    response_model: "synthetic",
    status: 200,
    duration_ms: 12,
    first_token_ms: 3,
    input_tokens: 1,
    output_tokens: 1,
    cached_input_tokens: null,
    cached_output_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
    reasoning_tokens: null,
    additive_cached_input_tokens: false,
    additive_cached_output_tokens: false,
    total_tokens: 2,
    upstream_host: "synthetic.invalid",
    user_agent: null,
    key_name: null,
    error_summary: null,
    capture_path: null,
    capture_status: "none",
    decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis.navigator, "clipboard");
});

describe("buildLogCurlCommand", () => {
  it("builds a streaming POST command with the persisted body shell-quoted", () => {
    const command = buildLogCurlCommand(
      entry({ incoming_request_body: `{"input":"it's fine"}` }),
      "http://127.0.0.1:7865/"
    );
    expect(command).toBe(
      `curl -sS -N -X POST 'http://127.0.0.1:7865/v1/responses' -H 'content-type: application/json' --data-raw '{"input":"it'\\''s fine"}'`
    );
  });

  it("omits method, body and stream flags when they do not apply", () => {
    const get = buildLogCurlCommand(
      entry({ method: "get", path: "v1/models", request_type: "http" }),
      "http://127.0.0.1:7865"
    );
    expect(get).toBe("curl -sS 'http://127.0.0.1:7865/v1/models'");
    const emptyPost = buildLogCurlCommand(
      entry({ request_type: "http", incoming_request_body: "" }),
      "http://127.0.0.1:7865"
    );
    expect(emptyPost).toBe("curl -sS -X POST 'http://127.0.0.1:7865/v1/responses'");
  });
});

describe("curl copy button", () => {
  it("copies the command for the open request from the detail panel", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const target = entry({ incoming_request_body: `{"model":"gpt-test"}` });
    try {
      await act(async () => root.render(<LogDetailPanel entry={target} onCollapse={() => {}} />));
      const button = container.querySelector<HTMLButtonElement>(".log-detail-copy-curl");
      expect(button).not.toBeNull();
      expect(button!.getAttribute("aria-label")).toBe("复制为 cURL 命令");
      await act(async () => {
        button!.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(buildLogCurlCommand(target, window.location.origin));
      expect(writeText.mock.calls[0][0]).toContain(`--data-raw '{"model":"gpt-test"}'`);
      expect(button!.textContent).toContain("已复制");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
