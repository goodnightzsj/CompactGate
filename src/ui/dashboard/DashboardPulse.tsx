import type { LogDrilldownFilter, RequestLogEntry } from "../../shared/types.js";
import { logStatusKind } from "../logs/log-utils.js";

const PULSE_WINDOW_MINUTES = 30;
const PULSE_BUCKET_MS = 60_000;

interface PulseBucket {
  requests: number;
  errors: number;
}

/**
 * A compact "live pulse" over the recent log page: one bar per minute for the
 * last half hour, error share painted at the top of each bar. It is derived
 * from the loaded log page (not a full-database statistic) and says so.
 */
export function DashboardPulse({ logs, onOpenLogs }: {
  logs: RequestLogEntry[];
  /** Opens logs filtered to one minute bucket's [from, to) window. */
  onOpenLogs?: (filter: LogDrilldownFilter) => void;
}) {
  const now = Date.now();
  const buckets: PulseBucket[] = Array.from({ length: PULSE_WINDOW_MINUTES }, () => ({ requests: 0, errors: 0 }));
  for (const entry of logs) {
    const time = Date.parse(entry.time);
    if (!Number.isFinite(time)) continue;
    const age = now - time;
    if (age < 0 || age >= PULSE_WINDOW_MINUTES * PULSE_BUCKET_MS) continue;
    const index = PULSE_WINDOW_MINUTES - 1 - Math.floor(age / PULSE_BUCKET_MS);
    buckets[index].requests += 1;
    if (logStatusKind(entry) === "error") buckets[index].errors += 1;
  }
  const total = buckets.reduce((sum, bucket) => sum + bucket.requests, 0);
  const errors = buckets.reduce((sum, bucket) => sum + bucket.errors, 0);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.requests));
  const active = buckets.slice(-2).some((bucket) => bucket.requests > 0);
  const successRate = total > 0 ? `${((1 - errors / total) * 100).toFixed(1)}%` : "—";
  const summary = total === 0
    ? "最近 30 分钟没有请求"
    : `最近 30 分钟 ${total} 次请求，${errors} 次错误，成功率 ${successRate}`;

  return (
    <section className={`dashboard-pulse ${active ? "is-active" : ""}`} aria-label="实时请求脉搏">
      <div className="dashboard-pulse-head">
        <div className="dashboard-pulse-title">
          <span className="dashboard-pulse-live-dot" aria-hidden="true" />
          <h3>实时脉搏</h3>
          <span className="dashboard-pulse-window">最近 30 分钟 · 每分钟</span>
        </div>
        <div className="dashboard-pulse-stats">
          <span><strong>{total}</strong> 请求</span>
          <span className={errors > 0 ? "is-error" : ""}><strong>{errors}</strong> 错误</span>
          <span><strong>{successRate}</strong> 成功</span>
        </div>
      </div>
      <div className="dashboard-pulse-chart" role={onOpenLogs ? "group" : "img"} aria-label={summary}>
        {buckets.map((bucket, index) => {
          const height = bucket.requests === 0 ? 0 : Math.max(10, Math.round((bucket.requests / max) * 100));
          const errorShare = bucket.errors === 0 ? 0 : Math.min(100, Math.round((bucket.errors / Math.max(1, bucket.requests)) * 100));
          const minutesAgo = PULSE_WINDOW_MINUTES - 1 - index;
          const relative = minutesAgo === 0 ? "刚刚" : `${minutesAgo} 分钟前`;
          const title = `${relative}：${bucket.requests} 请求，${bucket.errors} 错误`;
          const fill = (
            <span className="pulse-bar-fill" style={{ height: `${height}%` }}>
              {errorShare > 0 && <span className="pulse-bar-error" style={{ height: `${errorShare}%` }} />}
            </span>
          );
          if (onOpenLogs && bucket.requests > 0) {
            const to = now - minutesAgo * PULSE_BUCKET_MS;
            const from = to - PULSE_BUCKET_MS;
            return (
              <button
                key={index}
                type="button"
                className="pulse-bar has-requests is-clickable"
                aria-label={`查看 ${relative}（${bucket.requests} 请求，${bucket.errors} 错误）的日志`}
                title={`${title}。点击查看该分钟日志`}
                onClick={() => onOpenLogs({ from: new Date(from).toISOString(), to: new Date(to).toISOString() })}
              >
                {fill}
              </button>
            );
          }
          return (
            <span
              key={index}
              className={`pulse-bar ${bucket.requests > 0 ? "has-requests" : ""}`}
              title={title}
            >
              {fill}
            </span>
          );
        })}
      </div>
      <p className="dashboard-pulse-note">按请求开始时间聚合当前日志页，不代表全库统计。</p>
    </section>
  );
}
