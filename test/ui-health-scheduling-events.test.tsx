import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HealthResponse, SchedulingEvent } from "../src/shared/types.js";
import { HealthSchedulingEventsSection } from "../src/ui/health/HealthSchedulingEventsSection.js";

function event(overrides: Partial<SchedulingEvent> = {}): SchedulingEvent {
  return {
    at: "2026-12-29T00:00:01.000Z",
    scope: "primary",
    kind: "force_set",
    profile_id: "codex-b",
    profile_name: "Codex B",
    target_id: null,
    target_label: null,
    reset_scope: null,
    health_reset: null,
    stickiness_cleared: null,
    from_state: null,
    to_state: null,
    reason: null,
    ...overrides
  };
}

function healthWith(events: SchedulingEvent[]): HealthResponse {
  return { scheduling_events: events } as unknown as HealthResponse;
}

describe("HealthSchedulingEventsSection", () => {
  it("waits for the first health sample", () => {
    const markup = renderToStaticMarkup(<HealthSchedulingEventsSection health={null} />);
    expect(markup).toContain("最近调度事件");
    expect(markup).toContain("等待健康采样");
    expect(markup).toContain("0 条");
  });

  it("renders an empty state before any event is recorded", () => {
    const markup = renderToStaticMarkup(<HealthSchedulingEventsSection health={healthWith([])} />);
    expect(markup).toContain("暂无调度操作或状态变化记录");
    expect(markup).toContain("0 条");
  });

  it("describes operator actions and state transitions with scope badges and times", () => {
    const markup = renderToStaticMarkup(<HealthSchedulingEventsSection health={healthWith([
      event({ at: "2026-12-29T00:00:08.000Z", kind: "key_reset", scope: "claude", profile_id: "claude-a", profile_name: "Claude Main", target_id: "k1", target_label: "Claude Main · 主密钥", reset_scope: "stickiness", health_reset: false, stickiness_cleared: 1 }),
      event({ at: "2026-12-29T00:00:07.000Z", kind: "state_changed", scope: "claude", profile_id: "claude-a", profile_name: "Claude Main", target_id: "k1", target_label: "Claude Main · 主密钥", from_state: "rate_limited", to_state: "healthy", reason: "success" }),
      event({ at: "2026-12-29T00:00:06.000Z", kind: "state_changed", profile_id: "codex-b", profile_name: "Codex B", target_id: "codex-b", target_label: "Codex B", from_state: "healthy", to_state: "quarantined", reason: "auth" }),
      event({ at: "2026-12-29T00:00:05.000Z", kind: "candidate_reset", profile_id: "codex-a", profile_name: "Codex A", target_id: "codex-a", target_label: "Codex A", reset_scope: "stickiness", health_reset: false, stickiness_cleared: 2 }),
      event({ at: "2026-12-29T00:00:04.000Z", kind: "candidate_reset", profile_id: "codex-a", profile_name: "Codex A", target_id: "codex-a", target_label: "Codex A", reset_scope: "health", health_reset: true, stickiness_cleared: 0 }),
      event({ at: "2026-12-29T00:00:03.000Z", kind: "force_consumed", profile_id: "pool", profile_name: "Pool", target_id: "pool#k1", target_label: "Pool · 主键" }),
      event({ at: "2026-12-29T00:00:02.000Z", kind: "force_cancelled", profile_id: "codex-b", profile_name: "Codex B" }),
      event({ at: "2026-12-29T00:00:01.000Z", kind: "force_set", profile_id: "codex-b", profile_name: "Codex B" })
    ])} />);
    expect(markup).toContain("8 条");
    expect(markup).toContain("强制下一次 Primary 请求使用 Codex B");
    expect(markup).toContain("取消待生效的强制选择（Codex B）");
    expect(markup).toContain("强制选择已生效：Pool · 主键");
    expect(markup).toContain("重置 Codex A 的健康状态");
    expect(markup).toContain("清除 Codex A 的粘性会话 2 个");
    expect(markup).toContain("Codex B：正常 → 已隔离（认证失败）");
    expect(markup).toContain("Claude Main · 主密钥：限流冷却 → 正常（请求成功）");
    expect(markup).toContain("清除 Claude Main · 主密钥 的粘性会话 1 个");
    expect(markup).toContain("2026-12-29T00:00:08.000Z");
    expect(markup).toContain("is-primary");
    expect(markup).toContain("is-claude");
  });
});
