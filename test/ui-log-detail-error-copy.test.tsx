// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RequestLogEntry } from "../src/shared/types.js";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";

const entry = {
  request_id: "error-1",
  time: "2026-12-27T00:00:00.000Z",
  completed_at: "2026-12-27T00:00:01.000Z",
  route: "primary",
  method: "POST",
  path: "/v1/responses",
  endpoint: "/responses",
  request_type: "http",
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
  status: 502,
  duration_ms: 12,
  first_token_ms: null,
  input_tokens: null,
  output_tokens: null,
  cached_input_tokens: null,
  cached_output_tokens: null,
  cache_read_input_tokens: null,
  cache_creation_input_tokens: null,
  reasoning_tokens: null,
  additive_cached_input_tokens: false,
  additive_cached_output_tokens: false,
  total_tokens: null,
  upstream_host: "synthetic.invalid",
  user_agent: null,
  key_name: null,
  error_summary: "connect ECONNREFUSED 127.0.0.1:1",
  capture_path: null,
  capture_status: "none",
  decision_trace: null
} as RequestLogEntry;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis.navigator, "clipboard");
});

it("copies the full request error detail from the error section", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<LogDetailPanel entry={entry} onCollapse={() => {}} />));
    const error = container.querySelector(".log-detail-error")!;
    expect(error.textContent).toContain("请求异常");
    expect(error.textContent).toContain("connect ECONNREFUSED 127.0.0.1:1");
    const copy = container.querySelector<HTMLButtonElement>(".log-detail-copy-error")!;
    expect(copy.getAttribute("aria-label")).toBe("复制错误信息");
    await act(async () => { copy.click(); await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith("connect ECONNREFUSED 127.0.0.1:1");
    expect(copy.textContent).toContain("已复制");
  } finally {
    await act(async () => root.unmount());
  }
});
