import { routeLabel } from "../../shared/route-meta.js";
import type { RequestLogEntry } from "../../shared/types.js";
import { logErrorDetail, logStatusKind } from "../logs/log-utils.js";
import { formatDateTime, formatDurationMs } from "../shared/format.js";

const DASHBOARD_ERROR_LIMIT = 5;

/**
 * Latest failed requests from the loaded global window: a compact triage list.
 * Each row opens the request in the log inspector; the header jumps to the logs
 * page with only the error filter applied.
 */
export function DashboardRecentErrors({
  logs,
  onOpenLog,
  onOpenErrorLogs
}: {
  logs: RequestLogEntry[];
  onOpenLog?: (requestId: string) => void;
  onOpenErrorLogs?: () => void;
}) {
  const errorLogs = logs.filter((entry) => logStatusKind(entry) === "error");
  const errors = errorLogs.slice(0, DASHBOARD_ERROR_LIMIT);
  return (
    <section className="card dashboard-errors" aria-labelledby="dashboard-errors-title">
      <div className="card-header">
        <h3 id="dashboard-errors-title">最近错误</h3>
        <span className="dashboard-errors-meta">
          {errorLogs.length > 0
            ? `当前窗口 ${errorLogs.length} 条错误 · 显示最近 ${errors.length} 条`
            : "当前窗口无错误"}
        </span>
        {onOpenErrorLogs
          ? <button type="button" className="btn btn-sm dashboard-errors-open" onClick={onOpenErrorLogs}>查看全部错误 →</button>
          : <a className="dashboard-health-summary-link" href="/#logs?status=error">查看全部错误 →</a>}
      </div>
      {errors.length === 0 ? (
        <div className="empty-state dashboard-errors-empty">
          <strong>当前保留窗口内没有错误请求</strong>
          <span>失败请求出现后会在这里列出，点击可直接在日志中打开。</span>
        </div>
      ) : (
        <ul className="dashboard-error-list">
          {errors.map((entry) => (
            <li key={entry.request_id}>
              <button
                type="button"
                className="dashboard-error-item"
                disabled={!onOpenLog}
                onClick={() => onOpenLog?.(entry.request_id)}
              >
                <time>{formatDateTime(entry.time)}</time>
                <span className="log-status is-err">{entry.status}</span>
                <span className={`route-chip ${entry.route}`}>{routeLabel(entry.route)}</span>
                <strong>{entry.source_model ?? "未知模型"}</strong>
                <span className="dashboard-error-duration">{formatDurationMs(entry.duration_ms)}</span>
                <span className="dashboard-error-summary" title={logErrorDetail(entry)}>{logErrorDetail(entry)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
