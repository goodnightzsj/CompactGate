// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DashboardRecentErrors } from "../src/ui/dashboard/DashboardRecentErrors.js";
import type { RequestLogEntry } from "../src/shared/types.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function log(id: string, overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: id, sequence: 5, time: "2026-12-28T00:00:00Z", completed_at: "2026-12-28T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "gpt-a",
    target_model: "gpt-a", response_model: "gpt-a", response_model_source: "upstream", status: 200, duration_ms: 10,
    first_token_ms: 5, input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

describe("dashboard recent errors", () => {
  it("lists the latest five errors from the window and opens them in the logs", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenLog = vi.fn();
    const onOpenErrorLogs = vi.fn();
    const logs = [
      log("ok-1"),
      log("err-1", { status: 502, error_summary: "upstream down", source_model: "gpt-a" }),
      ...Array.from({ length: 5 }, (_, index) => log(`err-${index + 2}`, { status: 500, route: "claude" }))
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <DashboardRecentErrors logs={logs} onOpenLog={onOpenLog} onOpenErrorLogs={onOpenErrorLogs} />
      ));
      const rows = [...container.querySelectorAll<HTMLButtonElement>(".dashboard-error-item")];
      expect(rows).toHaveLength(5);
      expect(container.querySelector(".dashboard-errors-meta")?.textContent).toBe("当前窗口 6 条错误 · 显示最近 5 条");
      expect(rows[0].textContent).toContain("upstream down");
      expect(rows[0].textContent).toContain("502");
      expect(rows[0].textContent).toContain("gpt-a");
      expect(rows[1].textContent).toContain("HTTP 500");
      await act(async () => { rows[0].click(); });
      expect(onOpenLog).toHaveBeenCalledWith("err-1");
      await act(async () => { container.querySelector<HTMLButtonElement>(".dashboard-errors-open")!.click(); });
      expect(onOpenErrorLogs).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("collapses to a compact header with a fallback logs link when there are no errors", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<DashboardRecentErrors logs={[log("ok-1")]} />));
      expect(container.querySelectorAll(".dashboard-error-item")).toHaveLength(0);
      expect(container.querySelector(".dashboard-errors.is-empty")).not.toBeNull();
      expect(container.querySelector(".dashboard-errors-empty")).toBeNull();
      expect(container.querySelector(".dashboard-errors-meta")?.textContent).toBe("当前窗口无错误");
      expect(container.querySelector("a.dashboard-health-summary-link")?.getAttribute("href")).toBe("/#logs?status=error");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
