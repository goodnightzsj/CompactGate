import type * as React from "react";
import type { ClaudeScene, PublicConfig } from "../../shared/types.js";
import { CLAUDE_SCENES, CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { CustomSelect, type SelectOption } from "../shared/CustomSelect.js";
import { CLAUDE_SCENE_HINTS } from "./claude-scene-map.js";
import type { ConfigFormState } from "./types.js";

export function ClaudeSceneRoutingPanel({
  config,
  form,
  onFormChange
}: {
  config: PublicConfig | null;
  form: ConfigFormState;
  onFormChange: React.Dispatch<React.SetStateAction<ConfigFormState>>;
}) {
  const profiles = config?.profile_scopes.claude.profiles ?? [];
  const activeProfileId = config?.profile_scopes.claude.active_profile_id ?? null;
  const sceneMap = form.claudeSceneMap;
  const configuredCount = CLAUDE_SCENES.filter((scene) =>
    Boolean(sceneMap[scene]?.profile_id || sceneMap[scene]?.model)).length;

  function updateScene(scene: ClaudeScene, patch: Partial<{ profile_id: string; model: string }>) {
    onFormChange((previous) => ({
      ...previous,
      claudeSceneMap: {
        ...previous.claudeSceneMap,
        [scene]: { ...previous.claudeSceneMap[scene], ...patch }
      }
    }));
  }

  return (
    <section className="claude-scene-routing" aria-labelledby="claude-scene-routing-title">
      <div className="claude-scene-routing-head">
        <div>
          <p className="eyebrow">Claude 场景路由</p>
          <h3 id="claude-scene-routing-title">按场景选择档案与模型</h3>
          <p>
            每个场景可指定 Claude 档案和模型覆盖；留空跟随当前档案与请求模型。
            匹配顺序：长上下文 → 后台任务 → 网页搜索 → 思考 → 图片输入 → 默认对话；显式请求档案始终优先。
          </p>
        </div>
        <span className="map-counter">{configuredCount}/6 已指定</span>
      </div>
      <div className="claude-scene-routing-grid">
        {CLAUDE_SCENES.map((scene) => {
          const target = sceneMap[scene] ?? { profile_id: "", model: "" };
          const profileKnown = target.profile_id === "" ||
            profiles.some((profile) => profile.id === target.profile_id);
          const label = CLAUDE_SCENE_LABELS[scene];
          const profileOptions: SelectOption[] = [
            { value: "", label: "跟随当前档案", meta: "使用当前活动 Claude 档案" },
            ...(!profileKnown ? [{
              value: target.profile_id,
              label: `${target.profile_id}（档案不存在）`,
              meta: "请改选其他档案或清除"
            }] : []),
            ...profiles.map((profile) => ({
              value: profile.id,
              label: profile.name,
              meta: profile.id === activeProfileId ? "当前档案" : "Claude 档案"
            }))
          ];
          return (
            <div key={scene} className="claude-scene-routing-row">
              <span className="claude-scene-routing-scene">
                <strong>{label}</strong>
                <small>{CLAUDE_SCENE_HINTS[scene]}</small>
              </span>
              <div className="claude-scene-routing-controls">
                <CustomSelect
                  label={`${label}档案`}
                  value={target.profile_id}
                  options={profileOptions}
                  onChange={(profileId) => updateScene(scene, { profile_id: profileId })}
                  compact
                  wide
                />
                <input
                  className="input"
                  aria-label={`${label}模型`}
                  value={target.model}
                  placeholder="模型覆盖（留空跟随请求模型）"
                  onChange={(event) => updateScene(scene, { model: event.target.value })}
                  spellCheck={false}
                />
              </div>
            </div>
          );
        })}
      </div>
      <label className="field claude-scene-long-context" htmlFor="claude-long-context-bytes">
        <span className="field-label">长上下文阈值（bytes）</span>
        <input
          id="claude-long-context-bytes"
          className="input"
          type="number"
          min="0"
          max="104857600"
          step="1"
          value={form.claudeLongContextBytes}
          placeholder="0（关闭）"
          onChange={(event) => onFormChange((previous) => ({
            ...previous,
            claudeLongContextBytes: event.target.value === "" ? "" : Number(event.target.value)
          }))}
        />
        <span className="field-hint">
          按 system + messages + tools 的 UTF-8 文本字节数判定；0 或留空关闭长上下文场景，最大 104857600。
        </span>
      </label>
    </section>
  );
}
