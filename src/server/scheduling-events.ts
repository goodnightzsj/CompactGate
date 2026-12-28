import type {
  HealthSchedulingState,
  SchedulingEvent,
  SchedulingEventKind,
  SchedulingEventScope,
  SchedulingResetScope
} from "../shared/types.js";

/** Per-scope in-memory history; old entries roll off silently. */
export const SCHEDULING_EVENT_LIMIT = 25;
/** Combined snapshot cap shared by both scopes. */
export const SCHEDULING_EVENT_SNAPSHOT_LIMIT = 40;

export interface SchedulingEventRecord {
  /** Wall-clock milliseconds when the event happened. */
  at: number;
  scope: SchedulingEventScope;
  kind: SchedulingEventKind;
  profileId?: string | null;
  targetId?: string | null;
  resetScope?: SchedulingResetScope | null;
  healthReset?: boolean | null;
  stickinessCleared?: number | null;
  fromState?: HealthSchedulingState | null;
  toState?: HealthSchedulingState | null;
  reason?: string | null;
}

export interface SchedulingEventNames {
  profileName: string | null;
  targetLabel: string | null;
}

/**
 * Bounded newest-last record buffer. State classes own one buffer each and
 * expose `snapshot(resolve)` through their read-only health view; names are
 * resolved at read time so renames show the current profile/key label.
 */
export class SchedulingEventBuffer {
  private readonly records: SchedulingEventRecord[] = [];

  record(record: SchedulingEventRecord): void {
    this.records.push(record);
    if (this.records.length > SCHEDULING_EVENT_LIMIT) {
      this.records.splice(0, this.records.length - SCHEDULING_EVENT_LIMIT);
    }
  }

  snapshot(resolve: (record: SchedulingEventRecord) => SchedulingEventNames): SchedulingEvent[] {
    return [...this.records].reverse().map((record) => {
      const { profileName, targetLabel } = resolve(record);
      return {
        at: new Date(record.at).toISOString(),
        scope: record.scope,
        kind: record.kind,
        profile_id: record.profileId ?? null,
        profile_name: profileName,
        target_id: record.targetId ?? null,
        target_label: targetLabel,
        reset_scope: record.resetScope ?? null,
        health_reset: record.healthReset ?? null,
        stickiness_cleared: record.stickinessCleared ?? null,
        from_state: record.fromState ?? null,
        to_state: record.toState ?? null,
        reason: record.reason ?? null
      };
    });
  }
}

/** Merge per-scope event lists (each newest-first) into one newest-first list. */
export function mergeSchedulingEvents(...lists: SchedulingEvent[][]): SchedulingEvent[] {
  return lists
    .flat()
    .map((event, index) => ({ event, index }))
    .sort((left, right) => Date.parse(right.event.at) - Date.parse(left.event.at) || left.index - right.index)
    .slice(0, SCHEDULING_EVENT_SNAPSHOT_LIMIT)
    .map(({ event }) => event);
}
