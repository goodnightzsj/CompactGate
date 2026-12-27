import type { RequestLogEntry } from "../../shared/types.js";
import { formatDurationMs } from "../shared/format.js";
import { buildTimingSegments, timingMarkerPercent } from "./log-timing.js";

/**
 * Proportional bar showing where a request's time went, derived from the
 * decision trace (see `buildTimingSegments`). Legacy rows without a trace
 * render nothing rather than inventing a breakdown.
 */
export function LogTimingBar({ entry }: {
  entry: Pick<RequestLogEntry, "duration_ms" | "first_token_ms" | "decision_trace">;
}) {
  const breakdown = buildTimingSegments(entry);
  if (!breakdown) return null;
  const { total_ms: totalMs, segments } = breakdown;
  const markerPercent = timingMarkerPercent(entry.first_token_ms, totalMs);
  const segmentLabel = segments
    .map((segment) => `${segment.label} ${formatDurationMs(segment.end_ms - segment.start_ms)}`)
    .join("，");
  const trackLabel = markerPercent === null
    ? segmentLabel
    : `${segmentLabel}；首响应 ${formatDurationMs(entry.first_token_ms)}`;

  return (
    <section className="log-detail-section log-timing-section" aria-label="耗时分布">
      <div className="log-detail-section-head">
        <h3>耗时分布</h3>
        <span className="log-detail-note">
          {markerPercent === null
            ? `总耗时 ${formatDurationMs(totalMs)}`
            : `首响应 ${formatDurationMs(entry.first_token_ms)} · 总耗时 ${formatDurationMs(totalMs)}`}
        </span>
      </div>
      <div className="log-timing-track" role="img" aria-label={trackLabel}>
        {segments.map((segment) => (
          <span
            key={segment.key}
            className={`log-timing-segment is-${segment.key}`}
            style={{ width: `${((segment.end_ms - segment.start_ms) / totalMs) * 100}%` }}
            title={`${segment.label} ${formatDurationMs(segment.end_ms - segment.start_ms)}（${segment.start_ms}ms → ${segment.end_ms}ms）`}
          />
        ))}
        {markerPercent !== null && (
          <span className="log-timing-marker" style={{ left: `${markerPercent}%` }} aria-hidden="true" />
        )}
      </div>
      <ul className="log-timing-legend">
        {segments.map((segment) => (
          <li key={segment.key} className={`is-${segment.key}`}>
            <i aria-hidden="true" />
            <span>{segment.label}</span>
            <strong>{formatDurationMs(segment.end_ms - segment.start_ms)}</strong>
          </li>
        ))}
        {markerPercent !== null && (
          <li className="is-first-token">
            <i aria-hidden="true" />
            <span>首响应</span>
            <strong>{formatDurationMs(entry.first_token_ms)}</strong>
          </li>
        )}
      </ul>
    </section>
  );
}
