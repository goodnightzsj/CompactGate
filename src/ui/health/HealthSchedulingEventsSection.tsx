import type { HealthResponse, SchedulingEvent } from "../../shared/types.js";
import { formatShortDateTime } from "../shared/format.js";
import { SCHEDULING_STATE_LABELS as STATE_LABELS, downloadSchedulingEventsCsv } from "./scheduling-format.js";

const REASON_LABELS: Record<string, string> = {
  success: "请求成功",
  auth: "认证失败",
  quota: "配额失败",
  rate_limit: "限流",
  transient: "临时失败",
  model_incompatible: "模型不兼容",
  request_shape: "请求格式",
  client_cancel: "客户端取消"
};

function stateLabel(state: SchedulingEvent["from_state"]): string {
  return state ? STATE_LABELS[state] : "未知";
}

export function describeSchedulingEvent(event: SchedulingEvent): string {
  const profile = event.profile_name ?? event.profile_id ?? "当前默认路由";
  const target = event.target_label ?? event.target_id ?? profile;
  switch (event.kind) {
    case "force_set":
      return `强制下一次 Primary 请求使用 ${profile}`;
    case "force_cancelled":
      return `取消待生效的强制选择（${profile}）`;
    case "force_consumed":
      return `强制选择已生效：${target && target !== profile ? target : profile}`;
    case "candidate_reset":
    case "key_reset":
      return event.reset_scope === "health"
        ? `重置 ${target} 的健康状态`
        : `清除 ${target} 的粘性会话${event.stickiness_cleared !== null ? ` ${event.stickiness_cleared} 个` : ""}`;
    case "state_changed": {
      const reason = event.reason ? REASON_LABELS[event.reason] ?? event.reason : null;
      return `${target}：${stateLabel(event.from_state)} → ${stateLabel(event.to_state)}${reason ? `（${reason}）` : ""}`;
    }
  }
}

/**
 * Read-only recent scheduling audit trail: operator controls (force/cancel/reset)
 * and automatic candidate/key state transitions, newest first.
 */
export function HealthSchedulingEventsSection({ health }: { health: HealthResponse | null }) {
  const events = health?.scheduling_events ?? [];
  return (
    <section className="health-scheduling-events" aria-labelledby="health-scheduling-events-title">
      <div className="health-card-head">
        <div>
          <h2 id="health-scheduling-events-title">最近调度事件</h2>
        </div>
        <div className="health-scheduling-events-actions">
          <span className="health-scheduling-events-count">{events.length} 条</span>
          <button
            type="button"
            className="btn btn-sm health-scheduling-events-export"
            disabled={events.length === 0}
            title="导出最近调度事件 CSV（按页面顺序，不含请求正文与凭据）"
            onClick={() => downloadSchedulingEventsCsv(events)}
          >
            导出 CSV
          </button>
        </div>
      </div>
      {!health ? (
        <p className="health-runtime-empty" role="status">等待健康采样以显示调度事件。</p>
      ) : events.length === 0 ? (
        <p className="health-scheduling-events-empty">
          暂无调度操作或状态变化记录。强制选择、重置与失败转移事件会显示在这里，仅保留最近记录。
        </p>
      ) : (
        <ol className="health-scheduling-events-list">
          {events.map((event, index) => (
            <li
              key={`${event.at}-${event.kind}-${event.scope}-${event.target_id ?? event.profile_id ?? "none"}-${index}`}
              className="health-scheduling-events-item"
            >
              <span className={`health-scheduling-events-scope is-${event.scope}`}>
                {event.scope === "primary" ? "Primary" : "Claude"}
              </span>
              <span className="health-scheduling-events-text">{describeSchedulingEvent(event)}</span>
              <time className="health-scheduling-events-time" dateTime={event.at}>
                {formatShortDateTime(event.at)}
              </time>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
