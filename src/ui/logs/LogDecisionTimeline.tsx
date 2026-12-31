import type { DecisionStage, RequestDecisionTrace } from "../../shared/types.js";
import { formatSkippedTraceDetail } from "../../shared/selection-skip.js";

const STAGE_LABELS: Record<DecisionStage, string> = {
  route: "路由",
  profile: "档案",
  credential: "凭据",
  protocol: "协议",
  upstream: "上游",
  recovery: "恢复",
  result: "结果"
};

/**
 * Renders the persisted per-request decision timeline: why the request took
 * the route/profile/key it did, which upstream attempts happened, and how it
 * ended. Legacy rows without a trace show an explicit empty state instead of
 * pretending no decisions were made.
 */
export function LogDecisionTimeline({ trace }: { trace: RequestDecisionTrace | null | undefined }) {
  if (!trace || trace.events.length === 0) {
    return (
      <section className="log-detail-section log-trace-section" aria-label="决策时间线">
        <div className="log-detail-section-head">
          <h3>决策时间线</h3>
          <span className="log-detail-note">此请求未记录决策轨迹（旧版本或未采集）</span>
        </div>
      </section>
    );
  }

  return (
    <section className="log-detail-section log-trace-section" aria-label="决策时间线">
      <div className="log-detail-section-head">
        <h3>决策时间线</h3>
        <span className="log-detail-note">
          {trace.events.length} 步{trace.dropped_events > 0 ? ` · 省略中间 ${trace.dropped_events} 步` : ""}
        </span>
      </div>
      <ol className="decision-timeline">
        {trace.events.map((event) => {
          const detailEntries = event.detail ? Object.entries(event.detail).filter(([, value]) => value !== null) : [];
          const skipped = typeof event.detail?.skipped === "string"
            ? formatSkippedTraceDetail(event.detail.skipped)
            : null;
          return (
            <li
              key={event.seq}
              className={`decision-event stage-${event.stage} ${event.outcome === "failed" || event.outcome === "admission_rejected" || event.outcome === "rate_limit_rejected" ? "is-failure" : ""}`}
              data-stage={event.stage}
              data-outcome={event.outcome}
            >
              <span className="decision-event-dot" aria-hidden="true" />
              <div className="decision-event-body">
                <div className="decision-event-head">
                  <span className={`decision-stage-chip stage-${event.stage}`}>{STAGE_LABELS[event.stage]}</span>
                  <span className="decision-event-summary">{event.summary}</span>
                  <span className="decision-event-time">{event.at_ms}ms</span>
                </div>
                {skipped && <div className="decision-event-skipped">跳过候选：{skipped}</div>}
                {detailEntries.length > 0 && (
                  <details className="decision-event-detail">
                    <summary>查看字段</summary>
                    <dl>
                      {detailEntries.map(([key, value]) => (
                        <div key={key}>
                          <dt>{key}</dt>
                          <dd>{typeof value === "boolean" ? (value ? "true" : "false") : String(value)}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
