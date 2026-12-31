import { useId } from "react";
import type { ModelAccessMode } from "../../shared/types.js";
import type { ModelAccessFormState } from "./types.js";

const MODE_OPTIONS: ReadonlyArray<{ value: ModelAccessMode; label: string }> = [
  { value: "all", label: "全部模型" },
  { value: "allowlist", label: "仅允许列表中的模型" },
  { value: "denylist", label: "禁止列表中的模型" }
];

/**
 * Compact editor for one optional model access policy. It edits a local draft
 * only; the server validates and persists the policy on save.
 */
export function ModelAccessEditor({
  label,
  value,
  onChange,
  hint = "按上游映射后的精确模型名过滤，每行一个；路由与密钥策略取交集。这是本地筛选，不是上游授权。"
}: {
  label: string;
  value: ModelAccessFormState | null;
  onChange: (value: ModelAccessFormState | null) => void;
  hint?: string;
}) {
  const id = useId();
  const enabled = value !== null;
  const current = value ?? { mode: "all", modelsText: "" };
  return (
    <div className="model-access-editor">
      <label className="model-access-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => onChange(event.target.checked ? { mode: "all", modelsText: "" } : null)}
        />
        <span>{label}</span>
      </label>
      {enabled && (
        <div className="model-access-fields">
          <label className="model-access-mode" htmlFor={`${id}-mode`}>
            <span>模式</span>
            <select
              id={`${id}-mode`}
              aria-label={`${label}模式`}
              value={current.mode}
              onChange={(event) => onChange({ ...current, mode: event.target.value as ModelAccessMode })}
            >
              {MODE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
          {current.mode !== "all" && (
            <label className="model-access-models" htmlFor={`${id}-models`}>
              <span>模型名（每行一个，精确匹配，不支持通配符）</span>
              <textarea
                id={`${id}-models`}
                aria-label={`${label}模型列表`}
                rows={2}
                value={current.modelsText}
                placeholder="例如：gpt-5-codex"
                onChange={(event) => onChange({ ...current, modelsText: event.target.value })}
              />
            </label>
          )}
          <p className="field-hint">{hint}</p>
        </div>
      )}
    </div>
  );
}
