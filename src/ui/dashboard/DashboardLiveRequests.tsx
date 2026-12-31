import { useEffect, useRef, useState } from "react";
import { routeLabel } from "../../shared/route-meta.js";
import type { LiveRequestPhase, LiveRequestSnapshotEntry, StudioLiveEvent } from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";
import { subscribeDocumentVisibility } from "../shared/document-visibility.js";
import { formatDurationMs } from "../shared/format.js";

const LIVE_POLL_MS = 2000;
const PHASE_LABELS: Record<LiveRequestPhase, string> = {
  reading: "读取请求",
  preparing: "准备上游",
  upstream: "等待上游",
  settling: "结算中"
};

type LiveTransport = "stream" | "poll" | "fallback";

interface LiveSnapshot {
  requests: LiveRequestSnapshotEntry[];
  /** Local clock when this snapshot arrived; elapsed time ticks from here. */
  at: number;
}

const TRANSPORT_LABELS: Record<LiveTransport, string> = {
  stream: "实时推送",
  poll: "每 2 秒刷新",
  fallback: "实时通道重连中 · 每 2 秒轮询"
};

/**
 * "Now" view of the proxy: requests that are still being handled. The Studio
 * event stream pushes a `live` frame on every change; without EventSource (or
 * while it is reconnecting) the panel falls back to polling /api/live only
 * while the document is visible. Elapsed time ticks locally once per second
 * from the last pushed snapshot so rows stay readable between events.
 */
export function DashboardLiveRequests() {
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [transport, setTransport] = useState<LiveTransport>(() =>
    typeof window !== "undefined" && typeof window.EventSource === "function" ? "stream" : "poll"
  );
  const [now, setNow] = useState(() => Date.now());
  const transportRef = useRef(transport);

  useEffect(() => {
    transportRef.current = transport;
  }, [transport]);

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
    const commit = (requests: LiveRequestSnapshotEntry[]) => {
      if (disposed) return;
      const at = Date.now();
      setSnapshot({ requests, at });
      setNow(at);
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
            commit(data.requests);
            setError(null);
          }
        } catch (cause) {
          if (!disposed && !(cause instanceof DOMException && cause.name === "AbortError")) {
            setError(errorSummary(cause));
          }
        }
      }
      // A reconnect (`open`) may have switched back to the stream while this
      // request was in flight; only keep polling when the stream is not live.
      if (!disposed && transportRef.current !== "stream") timer = setTimeout(() => void poll(), LIVE_POLL_MS);
    }
    const onVisibility = () => {
      if (!document.hidden && transportRef.current !== "stream") void poll();
    };
    const unsubscribeVisibility = subscribeDocumentVisibility(onVisibility);

    const stream = typeof window.EventSource === "function" ? new EventSource("/api/events") : null;
    const handleOpen = () => {
      if (disposed) return;
      transportRef.current = "stream";
      setTransport("stream");
      setError(null);
      clearTimer();
      controller?.abort();
    };
    const handleLive = (event: MessageEvent<string>) => {
      if (disposed) return;
      try {
        const payload = JSON.parse(event.data) as StudioLiveEvent;
        commit(payload.requests);
        transportRef.current = "stream";
        setTransport("stream");
        setError(null);
        clearTimer();
      } catch (cause) {
        setError(errorSummary(cause));
      }
    };
    const handleStreamError = () => {
      if (disposed) return;
      if (transportRef.current !== "fallback") {
        transportRef.current = "fallback";
        setTransport("fallback");
        void poll();
      }
    };
    if (stream) {
      stream.addEventListener("open", handleOpen);
      stream.addEventListener("live", handleLive as EventListener);
      stream.addEventListener("error", handleStreamError);
    } else {
      void poll();
    }

    return () => {
      disposed = true;
      clearTimer();
      controller?.abort();
      unsubscribeVisibility();
      if (stream) {
        stream.removeEventListener("open", handleOpen);
        stream.removeEventListener("live", handleLive as EventListener);
        stream.removeEventListener("error", handleStreamError);
        stream.close();
      }
    };
  }, []);

  const requests = snapshot?.requests ?? null;
  const hasRequests = (requests?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasRequests) return;
    const ticker = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(ticker);
  }, [hasRequests]);

  const tickOffset = snapshot ? Math.max(0, now - snapshot.at) : 0;
  const count = requests?.length ?? null;
  return (
    <section className={`dashboard-live ${count ? "is-active" : ""}`} aria-label="在途请求">
      <div className="dashboard-live-head">
        <div className="dashboard-live-title">
          <span className="dashboard-live-dot" aria-hidden="true" />
          <h3>在途请求</h3>
          <span className="dashboard-live-window">{TRANSPORT_LABELS[transport]}</span>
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
              <span className="dashboard-live-elapsed">{formatDurationMs(entry.elapsed_ms + tickOffset)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
