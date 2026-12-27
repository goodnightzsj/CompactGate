import type { LogDrilldownFilter } from "../../shared/types.js";
import { dateInputsToRange, defaultUsageDates, inputDate } from "../analytics/analytics-data.js";

/** Quick rolling windows for the log start-time drilldown. */
export interface LogTimePreset {
  id: "15m" | "1h" | "24h";
  label: string;
  minutes: number;
}

export const LOG_TIME_PRESETS: readonly LogTimePreset[] = [
  { id: "15m", label: "最近 15 分钟", minutes: 15 },
  { id: "1h", label: "最近 1 小时", minutes: 60 },
  { id: "24h", label: "最近 24 小时", minutes: 24 * 60 }
];

/**
 * Anchors a rolling window at `now` on top of the current drilldown: an exact
 * response-model filter survives, while a calendar time zone from a stats
 * drilldown is dropped because the window no longer follows calendar days.
 */
export function applyLogTimePreset(
  drilldown: LogDrilldownFilter | undefined,
  preset: LogTimePreset,
  now: number
): LogDrilldownFilter {
  return {
    from: new Date(now - preset.minutes * 60_000).toISOString(),
    to: new Date(now).toISOString(),
    ...(drilldown?.model !== undefined ? { model: drilldown.model } : {})
  };
}

/**
 * Returns the preset whose window length matches the current drilldown, or
 * null. Calendar-day drilldowns never match, even when their span happens to
 * equal a preset length.
 */
export function activeLogTimePreset(drilldown: LogDrilldownFilter | undefined): LogTimePreset["id"] | null {
  if (!drilldown || drilldown.calendar_tz) return null;
  const span = Date.parse(drilldown.to) - Date.parse(drilldown.from);
  if (!Number.isFinite(span)) return null;
  return LOG_TIME_PRESETS.find((preset) => preset.minutes * 60_000 === span)?.id ?? null;
}

/**
 * Inclusive local calendar-day inputs (YYYY-MM-DD) the date picker opens with.
 * A drilldown maps to the days it covers; a missing, malformed or over-31-day
 * drilldown falls back to the default last-7-day window.
 */
export function logDrilldownDateInputs(
  drilldown: LogDrilldownFilter | undefined,
  now = new Date()
): { from: string; to: string } {
  const fallback = defaultUsageDates(now);
  if (!drilldown) return fallback;
  const from = inputDate(new Date(drilldown.from));
  const to = inputDate(new Date(Date.parse(drilldown.to) - 1));
  try {
    dateInputsToRange(from, to);
    return { from, to };
  } catch {
    return fallback;
  }
}

/**
 * Replaces the drilldown time window with inclusive local calendar days while
 * keeping an exact response-model filter. Always sets `calendar_tz`, so the
 * result no longer matches a rolling preset.
 */
export function applyLogDateRange(
  drilldown: LogDrilldownFilter | undefined,
  fromInput: string,
  toInput: string
): LogDrilldownFilter {
  return {
    ...dateInputsToRange(fromInput, toInput),
    ...(drilldown?.model !== undefined ? { model: drilldown.model } : {})
  };
}

/** Option copy for the drilldown time select: calendar days when zoned, raw timestamps otherwise. */
export function logDrilldownRange(drilldown: LogDrilldownFilter): { label: string; meta: string } {
  if (drilldown.calendar_tz) {
    return {
      label: `${inputDate(new Date(drilldown.from))} → ${inputDate(new Date(Date.parse(drilldown.to) - 1))}`,
      meta: "本地日历日 · 含首尾"
    };
  }
  return {
    label: `${new Date(drilldown.from).toLocaleString()} → ${new Date(drilldown.to).toLocaleString()}`,
    meta: "本地时间 · 含起点，不含终点"
  };
}
