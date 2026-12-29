import type { ConfigBackupDiffEntry } from "../../shared/types.js";

export function ConfigDiffView({
  changes,
  truncated,
  emptyText,
  heading = "与当前已保存配置的差异",
  beforeLabel = "当前",
  afterLabel,
  afterNote
}: {
  changes: ConfigBackupDiffEntry[];
  truncated: boolean;
  emptyText: string;
  heading?: string;
  beforeLabel?: string;
  afterLabel: string;
  afterNote: string;
}) {
  if (changes.length === 0) {
    return <p className="config-backup-diff-empty">{emptyText}</p>;
  }

  return (
    <>
      <div className="config-backup-diff-head">
        <strong>{heading}</strong>
        <span>
          {changes.length} 项
          {truncated ? "（仅显示前 200 项）" : ""} · {afterNote}
        </span>
      </div>
      <ul className="config-backup-diff-list">
        {changes.map((change) => (
          <li key={change.path}>
            <strong>{change.label}</strong>
            <dl>
              <div><dt>{beforeLabel}</dt><dd>{change.current}</dd></div>
              <div><dt>{afterLabel}</dt><dd>{change.backup}</dd></div>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}
