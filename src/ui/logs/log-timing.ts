import type { RequestLogEntry } from "../../shared/types.js";

export type LogTimingSegmentKey = "prepare" | "upstream" | "result" | "total";

export interface LogTimingSegment {
  key: LogTimingSegmentKey;
  label: string;
  start_ms: number;
  end_ms: number;
}

export interface LogTimingBreakdown {
  total_ms: number;
  segments: LogTimingSegment[];
}

const SEGMENT_LABELS: Record<LogTimingSegmentKey, string> = {
  prepare: "读取与准备",
  upstream: "上游",
  result: "结算",
  total: "总耗时"
};

function clampMs(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Splits a finished request's duration into at most three phases using the
 * decision trace: reading/preparing (request start until the first upstream
 * attempt), upstream (first attempt until the result event) and settling
 * (result event until completion). Zero-length phases are omitted; legacy rows
 * without a trace have no breakdown to show.
 */
export function buildTimingSegments(
  entry: Pick<RequestLogEntry, "duration_ms" | "decision_trace">
): LogTimingBreakdown | null {
  const events = entry.decision_trace?.events ?? [];
  if (events.length === 0) return null;
  const lastEventAt = events[events.length - 1].at_ms;
  const total = Math.max(entry.duration_ms, lastEventAt, 0);
  if (!Number.isFinite(total) || total <= 0) return null;

  const firstUpstream = events.find((event) => event.stage === "upstream" || event.stage === "recovery");
  const firstResult = events.find((event) => event.stage === "result");
  const prepareEnd = clampMs(firstUpstream?.at_ms ?? firstResult?.at_ms ?? lastEventAt, 0, total);
  const upstreamEnd = clampMs(firstResult?.at_ms ?? lastEventAt, prepareEnd, total);

  const segments: LogTimingSegment[] = [];
  const push = (key: LogTimingSegmentKey, start: number, end: number) => {
    if (end > start) {
      segments.push({ key, label: SEGMENT_LABELS[key], start_ms: start, end_ms: end });
    }
  };
  push("prepare", 0, prepareEnd);
  push("upstream", prepareEnd, upstreamEnd);
  push("result", upstreamEnd, total);
  if (segments.length === 0) return null;
  return { total_ms: total, segments };
}

/** Position of the first upstream data chunk on the 0–100 track, when known. */
export function timingMarkerPercent(firstTokenMs: number | null | undefined, totalMs: number): number | null {
  if (firstTokenMs === null || firstTokenMs === undefined || !Number.isFinite(firstTokenMs) || totalMs <= 0) {
    return null;
  }
  return clampMs((firstTokenMs / totalMs) * 100, 0, 100);
}
