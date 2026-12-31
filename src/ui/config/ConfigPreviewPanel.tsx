import type * as React from "react";
import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { routeLabel } from "../../shared/route-meta.js";
import { selectionSkipReasonLabel } from "../../shared/selection-skip.js";
import type { RoutePreviewResponse } from "../../shared/types.js";
import type { RoutePreviewMethod } from "../hooks/useRoutePreviewAction.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import { serializeRoutePreviewSummary } from "./route-preview-summary.js";
import { upstreamProtocolLabel } from "./profile-utils.js";

export function ConfigPreviewPanel({
  isPreviewing,
  previewPath,
  previewMethod,
  previewBody,
  previewHeaders,
  preview,
  previewError,
  onPathChange,
  onMethodChange,
  onBodyChange,
  onHeadersChange,
  onPreviewSubmit,
  onPreviewClear,
  draftAvailable = false,
  includeDraft = false,
  onIncludeDraftChange
}: {
  isPreviewing: boolean;
  previewPath: string;
  previewMethod: RoutePreviewMethod;
  previewBody: string;
  previewHeaders: string;
  preview: RoutePreviewResponse | null;
  previewError: string | null;
  onPathChange: (path: string) => void;
  onMethodChange: (method: RoutePreviewMethod) => void;
  onBodyChange: (body: string) => void;
  onHeadersChange: (headers: string) => void;
  onPreviewSubmit: (event: React.FormEvent) => void;
  onPreviewClear: () => void;
  /** The config page holds an unsaved draft that can be previewed before saving. */
  draftAvailable?: boolean;
  includeDraft?: boolean;
  onIncludeDraftChange?: (value: boolean) => void;
}) {
  const upstream = preview ? new URL(preview.upstream_url) : null;
  function selectPreset(method: RoutePreviewMethod, path: string) {
    onMethodChange(method);
    onPathChange(path);
  }
  return (
    <div className="config-preview-panel">
      <form className="config-preview-inputs" onSubmit={onPreviewSubmit}>
      <div className="field">
        <label className="field-label" htmlFor="preview-method">请求方法</label>
        <select id="preview-method" className="input" value={previewMethod}
          onChange={(event) => onMethodChange(event.target.value === "GET" ? "GET" : "POST")}>
          <option value="GET">GET</option>
          <option value="POST">POST</option>
        </select>
      </div>
      <div className="field">
        <label className="field-label" htmlFor="preview-path">请求路径</label>
        <div className="config-preview-actions">
          <button type="button" className="btn btn-sm" onClick={() => selectPreset("POST", "/v1/responses")}>普通响应</button>
          <button type="button" className="btn btn-sm" onClick={() => selectPreset("POST", "/v1/responses/compact")}>压缩响应</button>
          <button type="button" className="btn btn-sm" onClick={() => selectPreset("POST", "/anthropic/v1/messages")}>Claude 消息</button>
          <button type="button" className="btn btn-sm" onClick={() => selectPreset("GET", "/models")}>OpenAI 模型</button>
          <button type="button" className="btn btn-sm" onClick={() => selectPreset("GET", "/anthropic/models")}>Claude 模型</button>
        </div>
        <input id="preview-path" className="input" value={previewPath} onChange={(event) => onPathChange(event.target.value)} />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="preview-body">{previewMethod === "GET" ? "JSON 请求体（GET 忽略）" : "JSON 请求体"}</label>
        <textarea id="preview-body" className="textarea config-preview-body" disabled={previewMethod === "GET"}
          value={previewBody} onChange={(event) => onBodyChange(event.target.value)} rows={6} spellCheck={false} />
      </div>
      <details className="config-preview-headers" open={Boolean(previewError)}>
        <summary>请求头 <span>JSON · 可选</span></summary>
        <div className="field">
        <label className="field-label" htmlFor="preview-headers">请求头 JSON</label>
        <textarea id="preview-headers" className="textarea config-preview-body" value={previewHeaders} onChange={(event) => onHeadersChange(event.target.value)} rows={3} spellCheck={false} />
        </div>
      </details>
      {previewError && <div className="error-banner" role="alert">{previewError}</div>}
      {draftAvailable && (
        <div className="config-preview-draft">
          <label className="config-preview-draft-toggle">
            <input
              type="checkbox"
              checked={includeDraft}
              onChange={(event) => onIncludeDraftChange?.(event.target.checked)}
            />
            <span>使用未保存草稿试算</span>
          </label>
          <p>配置页有未保存的草稿。勾选后试算基于草稿；不会保存配置，也不影响运行中的请求。</p>
        </div>
      )}
      <div className="config-preview-actions">
        <button type="submit" className="btn btn-primary" disabled={isPreviewing}>{isPreviewing ? "试算中..." : "试算路由"}</button>
        {(preview || previewError || isPreviewing) && (
          <button type="button" className="btn btn-sm" onClick={onPreviewClear}>
            {isPreviewing ? "取消试算" : "清除试算"}
          </button>
        )}
      </div>
      </form>
      <section className="config-preview-output" aria-label="路由试算结果" aria-live="polite" aria-busy={isPreviewing}>
        <h3>试算结果 {preview?.used_draft && <span className="config-preview-tag">未保存草稿</span>}</h3>
        <p>{preview?.used_draft
          ? "基于配置页未保存草稿试算；草稿尚未保存，不影响运行配置。"
          : draftAvailable && includeDraft
            ? "将基于配置页未保存草稿试算；草稿尚未保存，不影响运行配置。"
            : draftAvailable
              ? "基于已保存的配置。勾选“使用未保存草稿试算”可先验证草稿。"
              : "基于已保存的配置，不包含未保存草稿。"}</p>
      {preview ? (
        <div className="config-preview-result">
          <div className="config-preview-result-actions">
            <CopyActionButton
              className="config-preview-copy-result"
              ariaLabel="复制试算结果"
              idleText="复制试算结果"
              copiedText="已复制"
              copiedStatus="已复制试算结果"
              getText={() => serializeRoutePreviewSummary(preview)}
            />
          </div>
          <div><span className="field-hint">路由</span><div><span className={`route-chip ${preview.route}`}>{routeLabel(preview.route)}</span></div></div>
          <div><span className="field-hint">压缩模式</span><div><code>{preview.compaction_mode ?? "-"}</code></div></div>
          <div><span className="field-hint">判定来源</span><div><code>{preview.detection_source ?? "-"}</code></div></div>
          <div><span className="field-hint">上游请求</span><div className="config-preview-mono">{preview.method} {upstream?.origin}{upstream?.pathname}</div></div>
          <div><span className="field-hint">入口协议</span><div><code>{protocolPreviewLabel(preview.ingress_protocol)}</code></div></div>
          <div><span className="field-hint">上游协议</span><div><code>{protocolPreviewLabel(preview.upstream_protocol)}</code></div></div>
          <div><span className="field-hint">协议路径</span><div><code>{preview.translation_mode === "translate" ? "协议转换 (translate)" : "直通 (passthrough)"}</code></div></div>
          <div><span className="field-hint">原始模型</span><div><code>{preview.source_model ?? "-"}</code></div></div>
          <div><span className="field-hint">目标模型</span><div><code>{preview.target_model ?? "-"}</code></div></div>
          {(preview.profile_id !== undefined || preview.profile_source || preview.profile_selection_reason) && (
            <div>
              <span className="field-hint">档案选择</span>
              <div className="config-preview-profile">
                <code>{previewProfileLabel(preview)}</code>
                {preview.profile_source && (
                  <span className="config-preview-tag">{profileSourceLabel(preview.profile_source)}</span>
                )}
                {preview.profile_selection_reason && (
                  <span className="config-preview-tag">{selectionReasonLabel(preview.profile_selection_reason)}</span>
                )}
              </div>
            </div>
          )}
          {preview.claude_scene && (
            <div>
              <span className="field-hint">Claude 场景</span>
              <div>
                <code>{CLAUDE_SCENE_LABELS[preview.claude_scene]}</code>
                {preview.scene_text_bytes !== undefined && (
                  <span className="config-preview-note"> · 文本 {preview.scene_text_bytes} bytes</span>
                )}
              </div>
            </div>
          )}
          {preview.model_access_error && (
            <div>
              <span className="field-hint">模型访问</span>
              <div className="config-preview-note" role="alert">{preview.model_access_error}</div>
            </div>
          )}
          {(preview.key_id || preview.key_label) && (
            <div>
              <span className="field-hint">调度密钥</span>
              <div className="config-preview-profile">
                <code>{preview.key_label ?? preview.key_id}</code>
                {preview.key_selection_reason && (
                  <span className="config-preview-tag">{keySelectionReasonLabel(preview.key_selection_reason)}</span>
                )}
              </div>
            </div>
          )}
          {preview.skipped && preview.skipped.length > 0 && (
            <div>
              <span className="field-hint">跳过候选</span>
              <div className="config-preview-profile">
                {preview.skipped.map((item) => (
                  <span key={`${item.key_id}:${item.reason}`} className="config-preview-tag">
                    {item.key_label || item.key_id} · {selectionSkipReasonLabel(item.reason)}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : <p className="config-preview-empty">
        <strong>{isPreviewing ? "正在试算..." : previewError ? "试算失败" : "选择路径后试算路由"}</strong>
        <span>{previewError ? "检查左侧输入后重试。" : "点击“试算路由”查看请求将使用的上游地址。"}</span>
      </p>}
      </section>
    </div>
  );
}

function protocolPreviewLabel(protocol: RoutePreviewResponse["ingress_protocol"]): string {
  return `${upstreamProtocolLabel(protocol)} (${protocol})`;
}

function selectionReasonLabel(reason: NonNullable<RoutePreviewResponse["profile_selection_reason"]>): string {
  switch (reason) {
    case "explicit_profile": return "显式档案";
    case "forced_profile": return "手动切换强制";
    case "fixed_active": return "固定当前档案";
    case "sticky": return "会话粘性";
    case "priority": return "优先级与健康评分";
    case "recovering": return "候选均在冷却，选择最早恢复";
    case "model_not_available": return "模型访问策略拒绝";
    case "empty": return "无可用候选";
  }
}

function previewProfileLabel(preview: RoutePreviewResponse): string {
  if (preview.profile_name) return preview.profile_name;
  if (preview.profile_id) return preview.profile_id;
  if (preview.profile_selection_reason === "empty") return "无可用候选";
  if (preview.profile_selection_reason === "model_not_available") return "模型访问策略拒绝";
  return "默认路由";
}

function profileSourceLabel(source: NonNullable<RoutePreviewResponse["profile_source"]>): string {
  switch (source) {
    case "explicit": return "显式档案";
    case "scene": return "场景路由";
    case "active": return "当前档案";
  }
}

function keySelectionReasonLabel(reason: NonNullable<RoutePreviewResponse["key_selection_reason"]>): string {
  switch (reason) {
    case "rotation_opt_out": return "固定首个";
    case "session_pin": return "会话粘性";
    case "priority_fill": return "优先级填充";
    case "priority_spread": return "优先级轮转";
    case "recovering": return "恢复选择";
    case "model_not_available": return "模型访问策略拒绝";
  }
}
