import { useCallback, useEffect, useRef, useState } from "react";
import type { ConfigBackupDiff, ConfigBackupMetadata } from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";
import { formatDateTime } from "../shared/format.js";
import { ConfigDiffView } from "./ConfigDiffView.js";

type BackupAction = { type: "restore" | "delete"; id: string };
type DiffState =
  | { id: string; status: "loading" }
  | { id: string; status: "loaded"; diff: ConfigBackupDiff }
  | { id: string; status: "error"; error: string };

/**
 * Server-side config backups created before every persisted write, plus a
 * manual snapshot button. Restoring replaces the live config and current
 * draft, so both destructive actions use an explicit inline confirmation and
 * refresh the rotated backup list after.
 */
export function ConfigBackupsPanel({
  restoreBackup,
  deleteBackup,
  hasPendingChanges
}: {
  restoreBackup: (backupId: string) => Promise<void>;
  deleteBackup: (backupId: string) => Promise<void>;
  hasPendingChanges: boolean;
}) {
  const [backups, setBackups] = useState<ConfigBackupMetadata[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<BackupAction | null>(null);
  const [confirming, setConfirming] = useState<BackupAction | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [diffState, setDiffState] = useState<DiffState | null>(null);
  const diffRequest = useRef(0);
  const busy = pending !== null || downloadingId !== null || creating || confirming !== null;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const payload = await api<{ backups: ConfigBackupMetadata[] }>("/api/config/backups");
      setBackups(payload.backups);
      setDiffState(null);
    } catch (cause) {
      setError(`备份列表读取失败：${errorSummary(cause)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function loadDiff(backupId: string) {
    const request = ++diffRequest.current;
    setDiffState({ id: backupId, status: "loading" });
    try {
      const diff = await api<ConfigBackupDiff>(
        `/api/config/backups/diff?backup_id=${encodeURIComponent(backupId)}`
      );
      if (request === diffRequest.current) setDiffState({ id: backupId, status: "loaded", diff });
    } catch (cause) {
      if (request === diffRequest.current) {
        setDiffState({ id: backupId, status: "error", error: errorSummary(cause) });
      }
    }
  }

  function toggleDiff(backupId: string) {
    if (diffState?.id === backupId) {
      diffRequest.current += 1;
      setDiffState(null);
      return;
    }
    void loadDiff(backupId);
  }

  async function downloadBackup(backup: ConfigBackupMetadata) {
    if (downloadingId || pending || creating) return;
    setDownloadingId(backup.id);
    setError(null);
    setNotice(null);
    try {
      const payload = await api<unknown>(`/api/config/backups/download?backup_id=${encodeURIComponent(backup.id)}`);
      const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `compactgate-config-backup-${backup.created_at.replace(/[:.]/g, "-")}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setNotice("已下载备份；文件可能包含直填 API key，请按凭据文件保管。");
    } catch (cause) {
      setError(`下载备份失败：${errorSummary(cause)}`);
    } finally {
      setDownloadingId(null);
    }
  }

  async function createBackup() {
    if (creating || pending || downloadingId) return;
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const payload = await api<{ backup: ConfigBackupMetadata }>("/api/config/backups", { method: "POST" });
      setNotice(`已创建备份（${formatDateTime(payload.backup.created_at)}）。`);
      await load();
    } catch (cause) {
      setError(`创建备份失败：${errorSummary(cause)}`);
    } finally {
      setCreating(false);
    }
  }

  async function run(action: BackupAction) {
    if (pending) return;
    setPending(action);
    setError(null);
    setNotice(null);
    diffRequest.current += 1;
    setDiffState(null);
    try {
      if (action.type === "restore") {
        await restoreBackup(action.id);
        setNotice("已从备份恢复配置，页面已采用恢复后的内容。");
      } else {
        await deleteBackup(action.id);
        setNotice("已删除备份。");
      }
      setConfirming(null);
      await load();
    } catch (cause) {
      setError(`${action.type === "restore" ? "恢复备份失败" : "删除备份失败"}：${errorSummary(cause)}`);
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="config-backups-panel" aria-labelledby="config-backups-title">
      <div className="config-backups-head">
        <div>
          <p className="eyebrow">服务端版本备份</p>
          <h3 id="config-backups-title">版本备份</h3>
          <p>
            每次保存、导入或恢复前会在配置文件旁保留上一份配置，也可随时“立即备份”当前已保存配置；默认只保留最近 3 份。
            备份可能包含直填 API key，请按凭据文件保管。
          </p>
        </div>
        <div className="config-backups-head-actions">
          <button type="button" className="btn btn-sm config-backup-create" disabled={loading || busy} onClick={() => void createBackup()}>
            {creating ? "备份中..." : "立即备份"}
          </button>
          <button type="button" className="btn btn-sm" disabled={loading || busy} onClick={() => void load()}>
            {loading ? "刷新中..." : "刷新备份"}
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" disabled={loading || busy} onClick={() => void load()}>
            重试
          </button>
        </div>
      )}
      {notice && <div className="inline-success" role="status">{notice}</div>}

      {backups === null && loading ? (
        <p className="config-backups-empty" role="status">正在读取备份列表…</p>
      ) : backups !== null && backups.length === 0 ? (
        <p className="config-backups-empty">暂无备份；保存、导入一次配置或点击“立即备份”后会出现。</p>
      ) : backups !== null && (
        <ul className="config-backups-list">
          {backups.map((backup, index) => {
            const confirmingThis = confirming?.id === backup.id;
            return (
              <li key={backup.id} className="config-backup-item">
                <div className="config-backup-copy">
                  <strong>{index === 0 ? "最新备份" : `备份 #${index + 1}`}</strong>
                  <span>{formatDateTime(backup.created_at)}</span>
                  <small>{formatBackupBytes(backup.size_bytes)}</small>
                </div>
                <div className="config-backup-actions">
                  <button
                    type="button"
                    className="ghost-button config-backup-diff-toggle"
                    aria-expanded={diffState?.id === backup.id}
                    disabled={busy}
                    onClick={() => toggleDiff(backup.id)}
                  >
                    {diffState?.id === backup.id ? "收起对比" : "对比当前配置"}
                  </button>
                  {confirmingThis ? (
                    <div className="config-backup-confirm" role="alert">
                      <span>
                        {confirming.type === "restore"
                          ? `恢复后会替换当前运行配置${hasPendingChanges ? "并丢弃未保存草稿" : ""}，确定恢复这份备份？`
                          : "确定删除这份备份？删除后无法恢复。"}
                      </span>
                      <div>
                        <button
                          type="button"
                          className="solid-button danger-solid-button"
                          disabled={pending !== null}
                          onClick={() => void run(confirming)}
                        >
                          {pending ? "处理中..." : confirming.type === "restore" ? "确认恢复" : "确认删除"}
                        </button>
                        <button
                          type="button"
                          className="ghost-button"
                          disabled={pending !== null}
                          onClick={() => setConfirming(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm config-backup-restore"
                        disabled={busy}
                        onClick={() => setConfirming({ id: backup.id, type: "restore" })}
                      >
                        恢复此备份
                      </button>
                      <button
                        type="button"
                        className="ghost-button config-backup-download"
                        disabled={busy}
                        title="下载这份备份的完整 JSON；文件可能包含直填 API key"
                        onClick={() => void downloadBackup(backup)}
                      >
                        {downloadingId === backup.id ? "下载中..." : "下载"}
                      </button>
                      <button
                        type="button"
                        className="ghost-button config-backup-delete"
                        disabled={busy}
                        onClick={() => setConfirming({ id: backup.id, type: "delete" })}
                      >
                        删除
                      </button>
                    </>
                  )}
                </div>
                {diffState?.id === backup.id && (
                  <div className="config-backup-diff" aria-live="polite">
                    {diffState.status === "loading" ? (
                      <p className="config-backup-diff-status" role="status">正在对比当前已保存配置…</p>
                    ) : diffState.status === "error" ? (
                      <div className="error-banner" role="alert">
                        <span>备份对比失败：{diffState.error}</span>
                        <button type="button" className="btn btn-sm" onClick={() => void loadDiff(backup.id)}>
                          重试
                        </button>
                      </div>
                    ) : (
                      <ConfigDiffView
                        changes={diffState.diff.changes}
                        truncated={diffState.diff.truncated}
                        emptyText="这份备份与当前已保存配置一致。"
                        afterLabel="备份"
                        afterNote="恢复后使用备份值"
                      />
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function formatBackupBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
}
