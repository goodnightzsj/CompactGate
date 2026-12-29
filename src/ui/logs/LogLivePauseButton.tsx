import { useEffect } from "react";
import { isEditableTarget } from "../shared/studio-commands.js";

export function LogLivePauseButton({
  livePaused,
  pausedLiveCount,
  onToggle
}: {
  livePaused: boolean;
  pausedLiveCount: number;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`btn btn-sm logs-live-toggle${livePaused ? " is-paused" : ""}`}
      aria-pressed={livePaused}
      aria-keyshortcuts="P"
      title={livePaused ? "恢复实时更新并刷新当前日志页" : "暂停实时插入；当前已加载列表保持不变"}
      onClick={onToggle}
    >
      {livePaused
        ? pausedLiveCount > 0 ? `恢复实时 · ${pausedLiveCount} 条` : "恢复实时"
        : "暂停实时"}
    </button>
  );
}

export function LogLivePausedNotice({
  livePaused,
  pausedLiveCount,
  onToggle
}: {
  livePaused: boolean;
  pausedLiveCount: number;
  onToggle: () => void;
}) {
  if (!livePaused) return null;
  return (
    <div className="logs-live-paused-notice" role="status">
      <span>
        实时更新已暂停{pausedLiveCount > 0 ? `，期间新增 ${pausedLiveCount} 条请求` : "；当前列表保持不变"}。
      </span>
      <button type="button" className="btn btn-sm" onClick={onToggle}>恢复并刷新</button>
    </div>
  );
}

/** Page-level `P` shortcut shared by the logs and samples pages. */
export function useLogLivePauseShortcut(onToggle?: () => void) {
  useEffect(() => {
    if (!onToggle) return undefined;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() !== "p") return;
      if (isEditableTarget(event.target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      onToggle?.();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onToggle]);
}
