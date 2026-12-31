import { useState } from "react";
import type {
  HealthResponse,
  PrimaryFailoverCandidateHealth,
  PrimaryFailoverHealth,
  PrimaryFailoverForceResult,
  PrimaryFailoverMode,
  PrimaryFailoverResetResult,
  PrimaryFailoverResetScope
} from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";
import { formatShortDateTime } from "../shared/format.js";
import {
  SCHEDULING_STATE_LABELS as STATE_LABELS,
  SCHEDULING_STATE_TONES as STATE_TONES,
  schedulingDeadlines as deadlines,
  schedulingFailureBreakdown as failureBreakdown
} from "./scheduling-format.js";

type PendingAction =
  | {
      kind: "reset";
      candidateId: string;
      candidateName: string;
      scope: PrimaryFailoverResetScope;
      stickyCount: number;
    }
  | {
      kind: "force";
      candidateId: string;
      profileId: string;
      profileName: string;
    };

interface Feedback {
  kind: "success" | "error";
  text: string;
}

function modeLabel(mode: PrimaryFailoverMode): string {
  if (mode === "pinned") return "下一次请求强制指定";
  if (mode === "fixed") return "固定档案";
  return "自动调度";
}

/**
 * Primary failover scheduling view with explicit operator controls: force the
 * next request onto one profile, cancel a pending force, or reset one
 * candidate's health evidence or sticky pins after inline confirmation.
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
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const failover = health?.primary_failover ?? null;

  async function confirmAction() {
    if (!pending) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (pending.kind === "force") {
        const result = await api<PrimaryFailoverForceResult>("/api/primary-failover/force", {
          method: "POST",
          body: JSON.stringify({ profile_id: pending.profileId, confirm: true })
        });
        const name = result.forced_profile_name ?? pending.profileName;
        setPending(null);
        setFeedback({
          kind: "success",
          text: `下一次 Primary 请求将强制选择 ${name}，之后恢复当前调度模式。`
        });
      } else {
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
      }
      onRefresh();
    } catch (error) {
      setFeedback({ kind: "error", text: errorSummary(error) });
    } finally {
      setBusy(false);
    }
  }

  async function cancelForced() {
    setBusy(true);
    setFeedback(null);
    try {
      await api<PrimaryFailoverForceResult>("/api/primary-failover/force", {
        method: "POST",
        body: JSON.stringify({ profile_id: null, confirm: true })
      });
      setFeedback({ kind: "success", text: "已取消待生效的强制选择。" });
      onRefresh();
    } catch (error) {
      setFeedback({ kind: "error", text: errorSummary(error) });
    } finally {
      setBusy(false);
    }
  }

  function askAction(next: PendingAction) {
    setFeedback(null);
    setPending(next);
  }

  return (
    <section className="health-primary-failover" aria-labelledby="health-primary-failover-title">
      <div className="health-card-head">
        <div>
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
          onAsk={askAction}
          onCancel={() => setPending(null)}
          onConfirm={() => void confirmAction()}
          onCancelForced={() => void cancelForced()}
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
  onConfirm,
  onCancelForced
}: {
  failover: PrimaryFailoverHealth;
  pending: PendingAction | null;
  busy: boolean;
  feedback: Feedback | null;
  onAsk: (next: PendingAction) => void;
  onCancel: () => void;
  onConfirm: () => void;
  onCancelForced: () => void;
}) {
  const healthy = failover.candidates.filter((candidate) => candidate.state === "healthy").length;
  const ready = failover.candidates.filter((candidate) =>
    candidate.state === "healthy" && (candidate.rate_limit_usage?.remaining ?? 1) > 0).length;
  const rateLimited = failover.candidates.filter((candidate) =>
    (candidate.rate_limit_usage?.remaining ?? 1) === 0).length;
  const blocked = failover.candidates.length - healthy;
  const forceableCandidateIds = new Set<string>();
  const seenProfiles = new Set<string>();
  for (const candidate of failover.candidates) {
    if (seenProfiles.has(candidate.profile_id)) continue;
    seenProfiles.add(candidate.profile_id);
    if (failover.forced_profile_id !== candidate.profile_id) {
      forceableCandidateIds.add(candidate.candidate_id);
    }
  }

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
        {rateLimited > 0 && (
          <span>
            速率窗口已满
            <strong className="is-bad">{rateLimited} 个</strong>
          </span>
        )}
      </div>
      {failover.forced_profile_id && (
        <div className="health-primary-failover-forced">
          <span role="status">
            下一次 Primary 请求将强制选择{" "}
            <strong>{failover.forced_profile_name ?? failover.forced_profile_id}</strong>，之后恢复当前调度模式。
          </span>
          <button type="button" className="ghost-button btn-sm" disabled={busy} onClick={onCancelForced}>
            取消强制选择
          </button>
        </div>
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
              canForce={forceableCandidateIds.has(candidate.candidate_id)}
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
  canForce,
  pending,
  busy,
  onAsk,
  onCancel,
  onConfirm
}: {
  candidate: PrimaryFailoverCandidateHealth;
  canForce: boolean;
  pending: PendingAction | null;
  busy: boolean;
  onAsk: (next: PendingAction) => void;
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
        {(candidate.queued ?? 0) > 0 && <span>排队 {candidate.queued}</span>}
        {candidate.admission && <span>准入 并发 {candidate.admission.max_in_flight} / 等待 {candidate.admission.max_pending} / {candidate.admission.max_wait_ms}ms</span>}
        {candidate.rate_limit && <span>速率 {candidate.rate_limit.max_requests} 次 / {candidate.rate_limit.window_ms}ms{candidate.rate_limit_usage ? ` · 窗口 ${candidate.rate_limit_usage.used}/${candidate.rate_limit.max_requests}${candidate.rate_limit_usage.remaining === 0 ? " 已满" : ""}` : ""}</span>}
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
      {(canForce || canResetHealth || canClearSticky) && !confirming && (
        <div className="health-primary-failover-actions">
          {canForce && (
            <button
              type="button"
              className="ghost-button btn-sm"
              disabled={busy}
              onClick={() => onAsk({
                kind: "force",
                candidateId: candidate.candidate_id,
                profileId: candidate.profile_id,
                profileName: candidate.profile_name
              })}
            >
              下次强制使用
            </button>
          )}
          {canResetHealth && (
            <button
              type="button"
              className="ghost-button btn-sm"
              disabled={busy}
              onClick={() => onAsk({
                kind: "reset",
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
                kind: "reset",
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
            {confirming.kind === "force"
              ? `确认强制下一次 Primary 请求使用 ${candidate.profile_name}？将清除现有会话粘性，下一次请求后恢复当前调度模式。`
              : confirming.scope === "health"
                ? `确认重置 ${candidate.name} 的健康状态？将清除成功/失败计数、冷却/隔离与模型冷却，下一次请求会重新探测。`
                : `确认清除 ${candidate.name} 的 ${confirming.stickyCount} 个粘性会话？已绑定的会话将重新参与调度。`}
          </p>
          <div>
            <button type="button" className="solid-button danger-solid-button" onClick={onConfirm} disabled={busy}>
              {busy
                ? "正在处理…"
                : confirming.kind === "force"
                  ? "确认强制"
                  : confirming.scope === "health" ? "确认重置" : "确认清除"}
            </button>
            <button type="button" className="ghost-button" onClick={onCancel} disabled={busy}>取消</button>
          </div>
        </div>
      )}
    </li>
  );
}
