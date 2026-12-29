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
      title={livePaused ? "恢复实时更新并刷新当前日志页" : "暂停实时插入；当前已加载列表保持不变"}
      onClick={onToggle}
    >
      {livePaused
        ? pausedLiveCount > 0 ? `恢复实时 · ${pausedLiveCount} 条` : "恢复实时"
        : "暂停实时"}
    </button>
  );
}
