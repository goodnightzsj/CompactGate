import type {
  HealthResponse,
  PrimaryFailoverCandidateHealth,
  PrimaryFailoverCandidateState,
  PrimaryFailoverHealth,
  PrimaryFailoverMode
} from "../../shared/types.js";
import { formatShortDateTime } from "../shared/format.js";

const STATE_LABELS: Record<PrimaryFailoverCandidateState, string> = {
  healthy: "正常",
  sticky_only: "仅粘性会话",
  rate_limited: "限流冷却",
  cooling: "临时冷却",
  quarantined: "已隔离"
};

const STATE_TONES: Record<PrimaryFailoverCandidateState, string> = {
  healthy: "is-good",
  sticky_only: "is-warn",
  rate_limited: "is-warn",
  cooling: "is-warn",
  quarantined: "is-bad"
};

function modeLabel(mode: PrimaryFailoverMode): string {
  if (mode === "pinned") return "下一次请求强制指定";
  if (mode === "fixed") return "固定档案";
  return "自动调度";
}

function deadlines(candidate: PrimaryFailoverCandidateHealth): string[] {
  const items: string[] = [];
  if (candidate.quarantine_until) items.push(`隔离至 ${formatShortDateTime(candidate.quarantine_until)}`);
  if (candidate.cooldown_until) items.push(`临时冷却至 ${formatShortDateTime(candidate.cooldown_until)}`);
  if (candidate.rate_limit_until) items.push(`限流至 ${formatShortDateTime(candidate.rate_limit_until)}`);
  if (candidate.sticky_only_until) items.push(`仅粘性会话至 ${formatShortDateTime(candidate.sticky_only_until)}`);
  return items;
}

function failureBreakdown(candidate: PrimaryFailoverCandidateHealth): string[] {
  const parts: string[] = [];
  if (candidate.auth_failures > 0) parts.push(`认证 ${candidate.auth_failures}`);
  if (candidate.quota_failures > 0) parts.push(`配额 ${candidate.quota_failures}`);
  if (candidate.rate_limit_failures > 0) parts.push(`限流 ${candidate.rate_limit_failures}`);
  if (candidate.transient_failures > 0) parts.push(`临时 ${candidate.transient_failures}`);
  if (candidate.empty_stream_failures > 0) parts.push(`含空流 ${candidate.empty_stream_failures}`);
  return parts;
}

/**
 * Read-only view of Primary failover scheduling: mode, candidate health,
 * cooldown deadlines, in-flight and sticky load, and model cooldowns.
 */
export function HealthPrimaryFailoverSection({
  health,
  onConfigure
}: {
  health: HealthResponse | null;
  onConfigure?: () => void;
}) {
  const failover = health?.primary_failover ?? null;

  return (
    <section className="health-primary-failover" aria-labelledby="health-primary-failover-title">
      <div className="health-card-head">
        <div>
          <p className="eyebrow">运行时</p>
          <h2 id="health-primary-failover-title">Primary 调度</h2>
        </div>
        {onConfigure && (
          <button type="button" className="ghost-button" onClick={onConfigure}>配置档案与路由</button>
        )}
      </div>
      {!failover ? (
        <p className="health-runtime-empty" role="status">等待健康采样以显示 Primary 调度状态。</p>
      ) : (
        <FailoverBody failover={failover} />
      )}
    </section>
  );
}

function FailoverBody({ failover }: { failover: PrimaryFailoverHealth }) {
  const ready = failover.candidates.filter((candidate) => candidate.state === "healthy").length;
  const blocked = failover.candidates.length - ready;

  return (
    <>
      <div className="health-primary-failover-summary" aria-label="Primary 调度摘要">
        <span>
          调度模式
          <strong className={failover.mode === "auto" ? "is-good" : ""}>{modeLabel(failover.mode)}</strong>
        </span>
        <span>候选<strong>{failover.candidates.length} 个</strong></span>
        <span>
          可接新流量
          <strong className={ready > 0 ? "is-good" : ""}>{ready} 个</strong>
        </span>
        <span>
          冷却或隔离
          <strong className={blocked > 0 ? "is-bad" : ""}>{blocked} 个</strong>
        </span>
      </div>
      {failover.forced_profile_id && (
        <p className="health-primary-failover-forced" role="status">
          下一次 Primary 请求将强制选择{" "}
          <strong>{failover.forced_profile_name ?? failover.forced_profile_id}</strong>，之后恢复当前调度模式。
        </p>
      )}
      {failover.candidates.length === 0 ? (
        <p className="health-primary-failover-empty">
          当前没有可调度的 Codex Primary 候选。请先在「配置档案与路由」保存 Codex 档案并设置当前档案。
        </p>
      ) : (
        <ul className="health-primary-failover-list">
          {failover.candidates.map((candidate) => (
            <CandidateRow key={candidate.candidate_id} candidate={candidate} />
          ))}
        </ul>
      )}
    </>
  );
}

function CandidateRow({ candidate }: { candidate: PrimaryFailoverCandidateHealth }) {
  const due = deadlines(candidate);
  const breakdown = failureBreakdown(candidate);

  return (
    <li className="health-primary-failover-candidate">
      <div className="health-primary-failover-candidate-head">
        <strong>{candidate.name}</strong>
        <span className="health-primary-failover-badges">
          {candidate.active && <span className="health-primary-failover-tag">当前档案</span>}
          {candidate.rotation_opt_out && <span className="health-primary-failover-tag">不轮换</span>}
          <span className={`health-runtime-badge ${STATE_TONES[candidate.state]}`}>
            {STATE_LABELS[candidate.state]}
          </span>
        </span>
      </div>
      <div className="health-primary-failover-candidate-meta">
        <span>成功 {candidate.successes} · 失败 {candidate.failures}</span>
        {candidate.in_flight > 0 && <span>进行中 {candidate.in_flight}</span>}
        {candidate.sticky_sessions > 0 && <span>粘性会话 {candidate.sticky_sessions}</span>}
        {candidate.key_priority > 0 && <span>优先级 {candidate.key_priority}</span>}
        {candidate.last_first_token_ms !== null && <span>首字 {candidate.last_first_token_ms} ms</span>}
        {candidate.last_result_at && <span>最近结果 {formatShortDateTime(candidate.last_result_at)}</span>}
      </div>
      {due.length > 0 && (
        <div className="health-primary-failover-deadlines">
          {due.map((item) => <span key={item}>{item}</span>)}
        </div>
      )}
      {candidate.model_cooldowns.length > 0 && (
        <div className="health-primary-failover-models">
          <span>模型冷却</span>
          {candidate.model_cooldowns.map((cooldown) => (
            <span key={cooldown.model} className="health-primary-failover-model">
              <code>{cooldown.model}</code> · 至 {formatShortDateTime(cooldown.until)} · {cooldown.reason}
            </span>
          ))}
        </div>
      )}
      {breakdown.length > 0 && (
        <div className="health-primary-failover-breakdown">
          <span>失败构成</span>
          <span>{breakdown.join(" · ")}</span>
        </div>
      )}
    </li>
  );
}
