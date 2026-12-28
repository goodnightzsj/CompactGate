import { describe, expect, it } from "vitest";
import {
  mergeSchedulingEvents,
  SCHEDULING_EVENT_LIMIT,
  SCHEDULING_EVENT_SNAPSHOT_LIMIT,
  SchedulingEventBuffer
} from "../src/server/scheduling-events.js";
import type { SchedulingEvent } from "../src/shared/types.js";

function event(at: string, kind: SchedulingEvent["kind"], profileId: string): SchedulingEvent {
  return {
    at,
    scope: "primary",
    kind,
    profile_id: profileId,
    profile_name: profileId,
    target_id: null,
    target_label: null,
    reset_scope: null,
    health_reset: null,
    stickiness_cleared: null,
    from_state: null,
    to_state: null,
    reason: null
  };
}

describe("SchedulingEventBuffer", () => {
  it("keeps the newest records first and rolls off past the limit", () => {
    const buffer = new SchedulingEventBuffer();
    for (let index = 0; index < SCHEDULING_EVENT_LIMIT + 5; index += 1) {
      buffer.record({
        at: 1_000 + index,
        scope: "primary",
        kind: "force_set",
        profileId: `p${index}`
      });
    }
    const events = buffer.snapshot((record) => ({
      profileName: `name-${record.profileId}`,
      targetLabel: null
    }));
    expect(events).toHaveLength(SCHEDULING_EVENT_LIMIT);
    expect(events[0]).toMatchObject({
      at: new Date(1_000 + SCHEDULING_EVENT_LIMIT + 4).toISOString(),
      profile_id: `p${SCHEDULING_EVENT_LIMIT + 4}`,
      profile_name: `name-p${SCHEDULING_EVENT_LIMIT + 4}`,
      target_id: null,
      reset_scope: null,
      from_state: null
    });
    expect(events[events.length - 1].profile_id).toBe("p5");
  });

  it("resolves target labels through the supplied callback", () => {
    const buffer = new SchedulingEventBuffer();
    buffer.record({
      at: 1_000,
      scope: "claude",
      kind: "key_reset",
      profileId: "claude-a",
      targetId: "k1",
      resetScope: "stickiness",
      healthReset: false,
      stickinessCleared: 2
    });
    expect(buffer.snapshot(() => ({
      profileName: "Claude A",
      targetLabel: "Claude A · 主密钥"
    }))).toEqual([{
      at: new Date(1_000).toISOString(),
      scope: "claude",
      kind: "key_reset",
      profile_id: "claude-a",
      profile_name: "Claude A",
      target_id: "k1",
      target_label: "Claude A · 主密钥",
      reset_scope: "stickiness",
      health_reset: false,
      stickiness_cleared: 2,
      from_state: null,
      to_state: null,
      reason: null
    }]);
  });
});

describe("mergeSchedulingEvents", () => {
  it("merges newest-first across scopes, keeps ties stable and caps the result", () => {
    const primary = [
      event("2026-12-29T00:00:03.000Z", "force_set", "p3"),
      event("2026-12-29T00:00:01.000Z", "force_set", "p1")
    ];
    const claude = [
      event("2026-12-29T00:00:03.000Z", "key_reset", "c3"),
      event("2026-12-29T00:00:02.000Z", "key_reset", "c2")
    ];
    expect(mergeSchedulingEvents(primary, claude).map((item) => item.profile_id)).toEqual(["p3", "c3", "c2", "p1"]);

    const many = Array.from({ length: SCHEDULING_EVENT_SNAPSHOT_LIMIT + 10 }, (_, index) =>
      event(new Date(1_000 + index).toISOString(), "force_set", `p${index}`)
    );
    const merged = mergeSchedulingEvents(many);
    expect(merged).toHaveLength(SCHEDULING_EVENT_SNAPSHOT_LIMIT);
    expect(merged[0].profile_id).toBe(`p${SCHEDULING_EVENT_SNAPSHOT_LIMIT + 9}`);
  });
});
