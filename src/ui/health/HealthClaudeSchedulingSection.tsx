import { useState } from "react";
import type {
  ClaudeSchedulingResetResult,
  ClaudeSchedulingResetScope,
  HealthClaudeKey,
  HealthClaudeScheduling,
  HealthClaudeScene,
  HealthResponse,
  PrimaryKeyStrategy
} from "../../shared/types.js";
import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { api, errorSummary } from "../shared/api.js";
import { formatShortDateTime } from "../shared/format.js";
import {
  SCHEDULING_STATE_LABELS,
  SCHEDULING_STATE_TONES,
  schedulingDeadlines,
  schedulingFailureBreakdown
} from "./scheduling-format.js";

function strategyLabel(strategy: PrimaryKeyStrategy): string {
  return strategy === "spread" ? "分摊轮询" : "先用满一把";
}

function sceneTag(scene: HealthClaudeScene): string | null {
  if (scene.profile_id) return "指定档案";
  if (scene.model) return "仅改模型";
  return null;
}

function sceneTarget(scene: HealthClaudeScene): string {
  return scene.effective_profile_name ?? scene.effective_profile_id ?? "默认路由";
}

interface PendingReset {
  profileId: string | null;
  keyId: string;
  keyLabel: string;
  scope: ClaudeSchedulingResetScope;
  stickyCount: number;
}

interface Feedback {
  kind: "success" | "error";
  text: string;
}

/**
 * Claude scene routing and per-profile key pool health with explicit operator
 * controls: reset one key's health evidence or clear its sticky pins after
 * inline confirmation.
 */
export function HealthClaudeSchedulingSection({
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
  const scheduling = health?.claude_scheduling ?? null;

  async function confirmReset() {
    if (!pending) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await api<ClaudeSchedulingResetResult>("/api/claude-scheduling/reset", {
        method: "POST",
        body: JSON.stringify({
          profile_id: pending.profileId,
          key_id: pending.keyId,
          scope: pending.scope,
          confirm: true
        })
      });
      const label = pending.keyLabel;
      setPending(null);
      setFeedback({
        kind: "success",
        text: pending.scope === "health"
          ? result.health_reset
            ? `已重置 ${label} 的健康状态，下一次请求会重新探测。`
            : `${label} 的健康状态已是干净状态。`
          : `已清除 ${label} 的 ${result.stickiness_cleared} 个粘性会话。`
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
    <section className="health-claude-scheduling" aria-labelledby="health-claude-scheduling-title">
      <div className="health-card-head">
        <div>
          <h2 id="health-claude-scheduling-title">Claude 调度</h2>
        </div>
        {onConfigure && (
          <button type="button" className="ghost-button" onClick={onConfigure}>配置 Claude 路由</button>
        )}
      </div>
      {!scheduling ? (
        <p className="health-runtime-empty" role="status">等待健康采样以显示 Claude 调度状态。</p>
      ) : (
        <SchedulingBody
          scheduling={scheduling}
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

function SchedulingBody({
  scheduling,
  pending,
  busy,
  feedback,
  onAsk,
  onCancel,
  onConfirm
}: {
  scheduling: HealthClaudeScheduling;
  pending: PendingReset | null;
  busy: boolean;
  feedback: Feedback | null;
  onAsk: (next: PendingReset) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const keys = scheduling.profiles.flatMap((profile) => profile.keys);
  const blocked = keys.filter((key) => key.state !== "healthy").length;
  const rateLimited = keys.filter((key) => (key.rate_limit_usage?.remaining ?? 1) === 0).length;
  const boundScenes = scheduling.scenes.filter((scene) => scene.profile_id || scene.model).length;
  const activeName = scheduling.active_profile_name ??
    (scheduling.active_profile_id ? scheduling.active_profile_id : "默认路由");

  return (
    <>
      <div className="health-claude-scheduling-summary" aria-label="Claude 调度摘要">
        <span>当前档案<strong className="is-good">{activeName}</strong></span>
        <span>场景绑定<strong>{boundScenes} / {scheduling.scenes.length}</strong></span>
        <span>密钥池<strong>{keys.length} 把</strong></span>
        <span>
          冷却或隔离
          <strong className={blocked > 0 ? "is-bad" : ""}>{blocked} 把</strong>
        </span>
        {rateLimited > 0 && (
          <span>
            速率窗口已满
            <strong className="is-bad">{rateLimited} 把</strong>
          </span>
        )}
      </div>
      <div className="health-claude-scheduling-block">
        <div className="health-claude-scheduling-block-head">
          <h3>场景路由</h3>
          <p>长上下文阈值：{scheduling.long_context_bytes > 0 ? `${scheduling.long_context_bytes} bytes` : "未启用"}</p>
        </div>
        <ul className="health-claude-scheduling-scenes">
          {scheduling.scenes.map((scene) => {
            const tag = sceneTag(scene);
            return (
              <li key={scene.scene} className="health-claude-scheduling-scene">
                <span className="health-claude-scheduling-scene-name">{CLAUDE_SCENE_LABELS[scene.scene]}</span>
                <span className="health-claude-scheduling-scene-target">
                  <strong>{sceneTarget(scene)}</strong>
                  <small>{scene.model ? `模型 ${scene.model}` : "跟随请求模型"}</small>
                  {tag && <span className="health-claude-scheduling-tag">{tag}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="health-claude-scheduling-block">
        <div className="health-claude-scheduling-block-head">
          <h3>密钥池</h3>
          <p>按 Claude 档案隔离；单密钥直连不参与轮换。</p>
        </div>
        {keys.length === 0 ? (
          <p className="health-claude-scheduling-empty">尚未配置 Claude 档案或启用的密钥池。</p>
        ) : (
          <div className="health-claude-scheduling-profiles">
            {scheduling.profiles.map((profile) => (
              <article key={profile.profile_id ?? "default"} className="health-claude-scheduling-profile">
                <div className="health-claude-scheduling-profile-head">
                  <h4>{profile.profile_name ?? "默认路由"}</h4>
                  <span className="health-claude-scheduling-badges">
                    {profile.active && <span className="health-claude-scheduling-tag">当前档案</span>}
                    {profile.rotation_opt_out && <span className="health-claude-scheduling-tag">不轮换</span>}
                    <span className="health-runtime-badge">{strategyLabel(profile.key_strategy)}</span>
                    {profile.sticky_reserve_seconds > 0 && (
                      <span className="health-runtime-badge">仅粘性保留 {profile.sticky_reserve_seconds}s</span>
                    )}
                  </span>
                </div>
                {profile.keys.length === 0 ? (
                  <p className="health-claude-scheduling-empty">此档案没有启用的密钥。</p>
                ) : (
                  <ul className="health-claude-scheduling-keys">
                    {profile.keys.map((item) => (
                      <KeyRow
                        key={item.key_id}
                        profileId={profile.profile_id}
                        item={item}
                        pending={pending}
                        busy={busy}
                        onAsk={onAsk}
                        onCancel={onCancel}
                        onConfirm={onConfirm}
                      />
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
      {feedback && (
        <p
          className={`health-claude-scheduling-feedback is-${feedback.kind}`}
          role={feedback.kind === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          {feedback.text}
        </p>
      )}
    </>
  );
}

function KeyRow({
  profileId,
  item,
  pending,
  busy,
  onAsk,
  onCancel,
  onConfirm
}: {
  profileId: string | null;
  item: HealthClaudeKey;
  pending: PendingReset | null;
  busy: boolean;
  onAsk: (next: PendingReset) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const due = schedulingDeadlines(item);
  const breakdown = schedulingFailureBreakdown(item);
  const label = item.key_label || (item.is_direct ? "直连密钥" : "未命名密钥");
  const canResetHealth = item.state !== "healthy" || item.failures > 0;
  const canClearSticky = item.sticky_sessions > 0;
  const confirming = pending?.profileId === profileId && pending?.keyId === item.key_id ? pending : null;

  return (
    <li className="health-claude-scheduling-key">
      <div className="health-claude-scheduling-key-head">
        <strong>{label}</strong>
        <span className="health-claude-scheduling-badges">
          {item.priority > 0 && <span className="health-claude-scheduling-tag">优先级 {item.priority}</span>}
          <span className={`health-runtime-badge ${SCHEDULING_STATE_TONES[item.state]}`}>
            {SCHEDULING_STATE_LABELS[item.state]}
          </span>
        </span>
      </div>
      <div className="health-claude-scheduling-key-meta">
        <span>成功 {item.successes} · 失败 {item.failures}</span>
        {item.in_flight > 0 && <span>进行中 {item.in_flight}</span>}
        {(item.queued ?? 0) > 0 && <span>排队 {item.queued}</span>}
        {item.admission && <span>准入 并发 {item.admission.max_in_flight} / 等待 {item.admission.max_pending} / {item.admission.max_wait_ms}ms</span>}
        {item.rate_limit && <span>速率 {item.rate_limit.max_requests} 次 / {item.rate_limit.window_ms}ms{item.rate_limit_usage ? ` · 窗口 ${item.rate_limit_usage.used}/${item.rate_limit.max_requests}${item.rate_limit_usage.remaining === 0 ? " 已满" : ""}` : ""}</span>}
        {item.sticky_sessions > 0 && <span>粘性会话 {item.sticky_sessions}</span>}
        {item.last_first_token_ms !== null && <span>首字 {item.last_first_token_ms} ms</span>}
        {item.last_result_at && <span>最近结果 {formatShortDateTime(item.last_result_at)}</span>}
      </div>
      {due.length > 0 && (
        <div className="health-claude-scheduling-deadlines">
          {due.map((text) => <span key={text}>{text}</span>)}
        </div>
      )}
      {breakdown.length > 0 && (
        <div className="health-claude-scheduling-breakdown">
          <span>失败构成</span>
          <span>{breakdown.join(" · ")}</span>
        </div>
      )}
      {(canResetHealth || canClearSticky) && !confirming && (
        <div className="health-claude-scheduling-actions">
          {canResetHealth && (
            <button
              type="button"
              className="ghost-button btn-sm"
              disabled={busy}
              onClick={() => onAsk({
                profileId,
                keyId: item.key_id,
                keyLabel: label,
                scope: "health",
                stickyCount: item.sticky_sessions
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
                profileId,
                keyId: item.key_id,
                keyLabel: label,
                scope: "stickiness",
                stickyCount: item.sticky_sessions
              })}
            >
              清除粘性会话
            </button>
          )}
        </div>
      )}
      {confirming && (
        <div className="health-claude-scheduling-confirm" role="alert">
          <p>
            {confirming.scope === "health"
              ? `确认重置 ${label} 的健康状态？将清除成功/失败计数、冷却/隔离与最近结果，下一次请求会重新探测。`
              : `确认清除 ${label} 的 ${confirming.stickyCount} 个粘性会话？已绑定的会话将重新参与调度。`}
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
