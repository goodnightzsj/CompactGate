import { formatByteSize } from "./format.js";

/**
 * Shared storage footprint row: used bytes, configured cap, percentage and a
 * progress bar. Used by the health runtime card and the config logging panel.
 */
export function StorageUsageMeter({
  label,
  bytes,
  maxBytes,
  pending = false
}: {
  label: string;
  bytes: number | null;
  maxBytes: number | null;
  pending?: boolean;
}) {
  const percent = bytes !== null && maxBytes !== null && maxBytes > 0
    ? Math.min(100, Math.round((bytes / maxBytes) * 100))
    : null;
  const tone = percent === null ? "" : percent >= 100 ? "is-bad" : percent >= 80 ? "is-warn" : "is-good";
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <span className="storage-usage-value">
          {pending ? "统计中…" : formatByteSize(bytes)}
          {maxBytes !== null && maxBytes > 0 ? ` / ${formatByteSize(maxBytes)}` : ""}
          {percent !== null ? ` · ${percent}%` : ""}
        </span>
        {percent !== null && (
          <span
            className={`storage-usage-meter ${tone}`}
            role="progressbar"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <span style={{ width: `${percent}%` }} />
          </span>
        )}
      </dd>
    </div>
  );
}
