// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { DecisionStage, RequestDecisionTrace, RequestLogEntry } from "../src/shared/types.js";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { LogTimingBar } from "../src/ui/logs/LogTimingBar.js";
import { buildTimingSegments, timingMarkerPercent } from "../src/ui/logs/log-timing.js";

function event(seq: number, at_ms: number, stage: DecisionStage, summary = "step") {
  return { seq, at_ms, stage, outcome: "ok", summary };
}

function trace(events: RequestDecisionTrace["events"]): RequestDecisionTrace {
  return { version: 1, events, dropped_events: 0 };
}

function entry(overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: "req-timing", sequence: 1, time: "2026-12-27T00:00:00Z", completed_at: "2026-12-27T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "stream",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "synthetic",
    target_model: "synthetic", response_model: "synthetic", status: 200, duration_ms: 120, first_token_ms: 50,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example.test", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

it("splits duration into prepare, upstream and settling phases from the trace", () => {
  const breakdown = buildTimingSegments(entry({
    duration_ms: 120,
    decision_trace: trace([
      event(1, 10, "route"),
      event(2, 12, "profile"),
      event(3, 14, "protocol"),
      event(4, 20, "upstream"),
      event(5, 100, "result")
    ])
  }));
  expect(breakdown).toEqual({
    total_ms: 120,
    segments: [
      { key: "prepare", label: "读取与准备", start_ms: 0, end_ms: 20 },
      { key: "upstream", label: "上游", start_ms: 20, end_ms: 100 },
      { key: "result", label: "结算", start_ms: 100, end_ms: 120 }
    ]
  });
});

it("returns no breakdown for legacy rows or zero-length requests", () => {
  expect(buildTimingSegments(entry())).toBeNull();
  expect(buildTimingSegments(entry({ decision_trace: trace([]) }))).toBeNull();
  expect(buildTimingSegments(entry({
    duration_ms: 0,
    decision_trace: trace([event(1, 0, "route")])
  }))).toBeNull();
});

it("omits zero-length phases and clamps events that outlive duration_ms", () => {
  expect(buildTimingSegments(entry({
    duration_ms: 50,
    decision_trace: trace([event(1, 0, "route"), event(2, 0, "upstream"), event(3, 0, "result")])
  }))).toEqual({
    total_ms: 50,
    segments: [{ key: "result", label: "结算", start_ms: 0, end_ms: 50 }]
  });

  const overrun = buildTimingSegments(entry({
    duration_ms: 120,
    decision_trace: trace([event(1, 10, "route"), event(2, 20, "upstream"), event(3, 130, "result")])
  }));
  expect(overrun).toEqual({
    total_ms: 130,
    segments: [
      { key: "prepare", label: "读取与准备", start_ms: 0, end_ms: 20 },
      { key: "upstream", label: "上游", start_ms: 20, end_ms: 130 }
    ]
  });

  const recoveryOnly = buildTimingSegments(entry({
    duration_ms: 80,
    decision_trace: trace([event(1, 10, "route"), event(2, 30, "recovery"), event(3, 60, "upstream")])
  }));
  expect(recoveryOnly?.segments).toEqual([
    { key: "prepare", label: "读取与准备", start_ms: 0, end_ms: 30 },
    { key: "upstream", label: "上游", start_ms: 30, end_ms: 60 },
    { key: "result", label: "结算", start_ms: 60, end_ms: 80 }
  ]);
});

it("positions the first-response marker within the track", () => {
  expect(timingMarkerPercent(null, 1000)).toBeNull();
  expect(timingMarkerPercent(undefined, 1000)).toBeNull();
  expect(timingMarkerPercent(250, 1000)).toBe(25);
  expect(timingMarkerPercent(1500, 1000)).toBe(100);
  expect(timingMarkerPercent(-5, 1000)).toBe(0);
  expect(timingMarkerPercent(10, 0)).toBeNull();
});

it("renders the timing bar inside the log detail only when a trace exists", () => {
  const withTrace = renderToStaticMarkup(<LogDetailPanel entry={entry({
    decision_trace: trace([event(1, 20, "route"), event(2, 60, "upstream"), event(3, 110, "result")])
  })} />);
  expect(withTrace).toContain('aria-label="耗时分布"');
  expect(withTrace).toContain("读取与准备");
  expect(withTrace).toContain("上游");
  expect(withTrace).toContain("结算");
  expect(withTrace).toContain("首响应");
  expect(withTrace).toContain("50ms");
  expect(withTrace).toContain("width:50%");
  expect(withTrace).toContain("left:41.66666666666667%");

  const legacy = renderToStaticMarkup(<LogDetailPanel entry={entry()} />);
  expect(legacy).not.toContain("耗时分布");
});

it("renders a proportional track and legend for the bar", () => {
  const markup = renderToStaticMarkup(<LogTimingBar entry={entry({
    duration_ms: 1000,
    first_token_ms: 400,
    decision_trace: trace([event(1, 100, "route"), event(2, 300, "upstream"), event(3, 900, "result")])
  })} />);
  expect(markup).toContain('role="img"');
  expect(markup).toContain("读取与准备 300ms");
  expect(markup).toContain("上游 600ms");
  expect(markup).toContain("结算 100ms");
  expect(markup).toContain("首响应 400ms");
  expect(markup).toContain("width:30%");
  expect(markup).toContain("width:60%");
  expect(markup).toContain("width:10%");
  expect(markup).toContain("left:40%");
});
