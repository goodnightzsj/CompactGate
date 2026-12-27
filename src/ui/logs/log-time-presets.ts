import type { LogDrilldownFilter } from "../../shared/types.js";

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
