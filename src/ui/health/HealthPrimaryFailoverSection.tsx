import { useState } from "react";
import type {
  HealthResponse,
  PrimaryFailoverCandidateHealth,
  PrimaryFailoverCandidateState,
  PrimaryFailoverHealth,
  PrimaryFailoverMode,
  PrimaryFailoverResetResult,
  PrimaryFailoverResetScope
} from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";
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

interface PendingReset {
  candidateId: string;
  candidateName: string;
  scope: PrimaryFailoverResetScope;
  stickyCount: number;
}

interface Feedback {
  kind: "success" | "error";
  text: string;
}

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
 * Primary failover scheduling view with explicit operator controls: reset one
 * candidate's health evidence or clear its sticky pins after inline confirmation.
 */
export function HealthPrimaryFailoverSection({
  health,
  onRefresh,
  onConfigure
}: {
  health: HealthResponse | null;
  onRefresh: () => void;
  onConfigure?: () => void;
}) {
  const [pending, setPending] = useState<PendingReset | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const failover = health?.primary_failover ?? null;

  async function confirmReset() {
    if (!pending) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await api<PrimaryFailoverResetResult>("/api/primary-failover/reset", {
        method: "POST",
        body: JSON.stringify({ candidate_id: pending.candidateId, scope: pending.scope, confirm: true })
      });
      const name = pending.candidateName;
      setPending(null);
      setFeedback({
        kind: "success",
        text: pending.scope === "health"
          ? result.health_reset
            ? `已重置 ${name} 的健康状态，下一次请求会重新探测。`
            : `${name} 的健康状态已是干净状态。`
          : `已清除 ${name} 的 ${result.stickiness_cleared} 个粘性会话。`
      });
      onRefresh();
    } catch (error) {
      setFeedback({ kind: "error", text: errorSummary(error) });
    } finally {
      setBusy(false);
    }
  }

  function askReset(next: PendingReset) {
    setFeedback(null);
    setPending(next);
  }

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
        <FailoverBody
          failover={failover}
          pending={pending}
          busy={busy}
          feedback={feedback}
          onAsk={askReset}
          onCancel={() => setPending(null)}
          onConfirm={() => void confirmReset()}
        />
      )}
    </section>
  );
}

function FailoverBody({
  failover,
  pending,
  busy,
  feedback,
  onAsk,
  onCancel,
  onConfirm
}: {
  failover: PrimaryFailoverHealth;
  pending: PendingReset | null;
  busy: boolean;
  feedback: Feedback | null;
  onAsk: (next: PendingReset) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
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
            <CandidateRow
              key={candidate.candidate_id}
              candidate={candidate}
              pending={pending}
              busy={busy}
              onAsk={onAsk}
              onCancel={onCancel}
              onConfirm={onConfirm}
            />
          ))}
        </ul>
      )}
      {feedback && (
        <p
          className={`health-primary-failover-feedback is-${feedback.kind}`}
          role={feedback.kind === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          {feedback.text}
        </p>
      )}
    </>
  );
}

function CandidateRow({
  candidate,
  pending,
  busy,
  onAsk,
  onCancel,
  onConfirm
}: {
  candidate: PrimaryFailoverCandidateHealth;
  pending: PendingReset | null;
  busy: boolean;
  onAsk: (next: PendingReset) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const due = deadlines(candidate);
  const breakdown = failureBreakdown(candidate);
  const canResetHealth = candidate.state !== "healthy" || candidate.failures > 0 || candidate.model_cooldowns.length > 0;
  const canClearSticky = candidate.sticky_sessions > 0;
  const confirming = pending?.candidateId === candidate.candidate_id ? pending : null;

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
      {(canResetHealth || canClearSticky) && !confirming && (
        <div className="health-primary-failover-actions">
          {canResetHealth && (
            <button
              type="button"
              className="ghost-button btn-sm"
              disabled={busy}
              onClick={() => onAsk({
                candidateId: candidate.candidate_id,
                candidateName: candidate.name,
                scope: "health",
                stickyCount: candidate.sticky_sessions
              })}
            >
              重置健康
            </button>
          )}
          {canClearSticky && (
            <button
              type="button"
              className="ghost-button btn-sm"
              disabled={busy}
              onClick={() => onAsk({
                candidateId: candidate.candidate_id,
                candidateName: candidate.name,
                scope: "stickiness",
                stickyCount: candidate.sticky_sessions
              })}
            >
              清除粘性会话
            </button>
          )}
        </div>
      )}
      {confirming && (
        <div className="health-primary-failover-confirm" role="alert">
          <p>
            {confirming.scope === "health"
              ? `确认重置 ${candidate.name} 的健康状态？将清除成功/失败计数、冷却/隔离与模型冷却，下一次请求会重新探测。`
              : `确认清除 ${candidate.name} 的 ${confirming.stickyCount} 个粘性会话？已绑定的会话将重新参与调度。`}
          </p>
          <div>
            <button type="button" className="solid-button danger-solid-button" onClick={onConfirm} disabled={busy}>
              {busy ? "正在处理…" : confirming.scope === "health" ? "确认重置" : "确认清除"}
            </button>
            <button type="button" className="ghost-button" onClick={onCancel} disabled={busy}>取消</button>
          </div>
        </div>
      )}
    </li>
  );
}
