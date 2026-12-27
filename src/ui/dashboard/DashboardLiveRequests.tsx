import { useEffect, useState } from "react";
import { routeLabel } from "../../shared/route-meta.js";
import type { LiveRequestPhase, LiveRequestSnapshotEntry } from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";
import { formatDurationMs } from "../shared/format.js";

const LIVE_POLL_MS = 2000;
const PHASE_LABELS: Record<LiveRequestPhase, string> = {
  reading: "读取请求",
  preparing: "准备上游",
  upstream: "等待上游",
  settling: "结算中"
};

/**
 * "Now" view of the proxy: requests that are still being handled, polled only
 * while the document is visible. Complements the decision trace (which explains
 * finished requests) with the currently open ones.
 */
export function DashboardLiveRequests() {
  const [requests, setRequests] = useState<LiveRequestSnapshotEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    async function poll() {
      clearTimer();
      if (disposed) return;
      if (!document.hidden) {
        controller?.abort();
        controller = new AbortController();
        try {
          const data = await api<{ requests: LiveRequestSnapshotEntry[] }>("/api/live", { signal: controller.signal });
          if (!disposed) {
            setRequests(data.requests);
            setError(null);
          }
        } catch (cause) {
          if (!disposed && !(cause instanceof DOMException && cause.name === "AbortError")) {
            setError(errorSummary(cause));
          }
        }
      }
      if (!disposed) timer = setTimeout(() => void poll(), LIVE_POLL_MS);
    }
    const onVisibility = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      disposed = true;
      clearTimer();
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const count = requests?.length ?? null;
  return (
    <section className={`dashboard-live ${count ? "is-active" : ""}`} aria-label="在途请求">
      <div className="dashboard-live-head">
        <div className="dashboard-live-title">
          <span className="dashboard-live-dot" aria-hidden="true" />
          <h3>在途请求</h3>
          <span className="dashboard-live-window">每 2 秒刷新</span>
        </div>
        <div className="dashboard-live-stats">
          <span><strong>{count ?? "—"}</strong> 正在处理</span>
          {error && <span className="is-error">刷新失败</span>}
        </div>
      </div>
      {requests === null ? (
        <p className="dashboard-live-empty" role="status">
          {error ? `无法读取在途请求：${error}` : "正在读取在途请求…"}
        </p>
      ) : requests.length === 0 ? (
        <p className="dashboard-live-empty">{error ? `无法读取在途请求：${error}` : "当前没有正在处理的代理请求。"}</p>
      ) : (
        <ul className="dashboard-live-list">
          {requests.map((entry) => (
            <li key={entry.request_id} className="dashboard-live-item">
              {entry.route
                ? <span className={`route-chip ${entry.route}`}>{routeLabel(entry.route)}</span>
                : <span className="route-chip">路由中</span>}
              <code className="dashboard-live-path">{entry.method} {entry.path}</code>
              <span className={`dashboard-live-phase is-${entry.phase}`}>
                {PHASE_LABELS[entry.phase] ?? entry.phase}
                {entry.attempt > 1 ? ` · 第 ${entry.attempt} 次尝试` : ""}
              </span>
              <span className="dashboard-live-meta">{entry.profile_id ?? "—"}</span>
              <span className="dashboard-live-meta">{entry.upstream_host ?? "—"}</span>
              <span className="dashboard-live-elapsed">{formatDurationMs(entry.elapsed_ms)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
