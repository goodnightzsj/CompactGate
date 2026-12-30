import type { HealthSchedulingState, SchedulingEvent } from "../../shared/types.js";
import { csvDocument, downloadCsv } from "../shared/csv.js";
import { formatShortDateTime } from "../shared/format.js";

export const SCHEDULING_STATE_LABELS: Record<HealthSchedulingState, string> = {
  healthy: "正常",
  sticky_only: "仅粘性会话",
  rate_limited: "限流冷却",
  cooling: "临时冷却",
  quarantined: "已隔离"
};

export const SCHEDULING_STATE_TONES: Record<HealthSchedulingState, string> = {
  healthy: "is-good",
  sticky_only: "is-warn",
  rate_limited: "is-warn",
  cooling: "is-warn",
  quarantined: "is-bad"
};

interface SchedulingDeadlines {
  quarantine_until: string | null;
  cooldown_until: string | null;
  rate_limit_until: string | null;
  sticky_only_until: string | null;
}

export function schedulingDeadlines(item: SchedulingDeadlines): string[] {
  const items: string[] = [];
  if (item.quarantine_until) items.push(`隔离至 ${formatShortDateTime(item.quarantine_until)}`);
  if (item.cooldown_until) items.push(`临时冷却至 ${formatShortDateTime(item.cooldown_until)}`);
  if (item.rate_limit_until) items.push(`限流至 ${formatShortDateTime(item.rate_limit_until)}`);
  if (item.sticky_only_until) items.push(`仅粘性会话至 ${formatShortDateTime(item.sticky_only_until)}`);
  return items;
}

interface SchedulingFailures {
  auth_failures: number;
  quota_failures: number;
  rate_limit_failures: number;
  transient_failures: number;
  empty_stream_failures?: number;
}

export function schedulingFailureBreakdown(item: SchedulingFailures): string[] {
  const parts: string[] = [];
  if (item.auth_failures > 0) parts.push(`认证 ${item.auth_failures}`);
  if (item.quota_failures > 0) parts.push(`配额 ${item.quota_failures}`);
  if (item.rate_limit_failures > 0) parts.push(`限流 ${item.rate_limit_failures}`);
  if (item.transient_failures > 0) parts.push(`临时 ${item.transient_failures}`);
  if ((item.empty_stream_failures ?? 0) > 0) parts.push(`含空流 ${item.empty_stream_failures}`);
  return parts;
}

export const SCHEDULING_EVENTS_CSV_HEADER = [
  "time",
  "scope",
  "kind",
  "profile_id",
  "profile_name",
  "target_id",
  "target_label",
  "reset_scope",
  "health_reset",
  "stickiness_cleared",
  "from_state",
  "to_state",
  "reason"
] as const;

export function schedulingEventsCsv(events: SchedulingEvent[]): string {
  return csvDocument(SCHEDULING_EVENTS_CSV_HEADER, events.map((event) => [
    event.at,
    event.scope,
    event.kind,
    event.profile_id,
    event.profile_name,
    event.target_id,
    event.target_label,
    event.reset_scope,
    event.health_reset === null ? null : String(event.health_reset),
    event.stickiness_cleared,
    event.from_state,
    event.to_state,
    event.reason
  ]));
}

export function schedulingEventsCsvFilename(now: Date = new Date()): string {
  return `compactgate-scheduling-events-${now.toISOString().slice(0, 10)}.csv`;
}

export function downloadSchedulingEventsCsv(events: SchedulingEvent[], now: Date = new Date()): void {
  downloadCsv(schedulingEventsCsvFilename(now), schedulingEventsCsv(events));
}
