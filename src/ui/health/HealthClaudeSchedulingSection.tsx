import type {
  HealthClaudeKey,
  HealthClaudeScheduling,
  HealthClaudeScene,
  HealthResponse,
  PrimaryKeyStrategy
} from "../../shared/types.js";
import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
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

/**
 * Read-only view of Claude scene routing and per-profile key pool health.
 */
export function HealthClaudeSchedulingSection({
  health,
  onConfigure
}: {
  health: HealthResponse | null;
  onConfigure?: () => void;
}) {
  const scheduling = health?.claude_scheduling ?? null;

  return (
    <section className="health-claude-scheduling" aria-labelledby="health-claude-scheduling-title">
      <div className="health-card-head">
        <div>
          <p className="eyebrow">运行时</p>
          <h2 id="health-claude-scheduling-title">Claude 调度</h2>
        </div>
        {onConfigure && (
          <button type="button" className="ghost-button" onClick={onConfigure}>配置 Claude 路由</button>
        )}
      </div>
      {!scheduling ? (
        <p className="health-runtime-empty" role="status">等待健康采样以显示 Claude 调度状态。</p>
      ) : (
        <SchedulingBody scheduling={scheduling} />
      )}
    </section>
  );
}

function SchedulingBody({ scheduling }: { scheduling: HealthClaudeScheduling }) {
  const keys = scheduling.profiles.flatMap((profile) => profile.keys);
  const blocked = keys.filter((key) => key.state !== "healthy").length;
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
                    {profile.keys.map((item) => <KeyRow key={item.key_id} item={item} />)}
                  </ul>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function KeyRow({ item }: { item: HealthClaudeKey }) {
  const due = schedulingDeadlines(item);
  const breakdown = schedulingFailureBreakdown(item);
  const label = item.key_label || (item.is_direct ? "直连密钥" : "未命名密钥");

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
    </li>
  );
}
