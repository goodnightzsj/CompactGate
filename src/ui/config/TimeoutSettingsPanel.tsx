import type { Dispatch, SetStateAction } from "react";
import type { ConfigFormState } from "./types.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

const TIMEOUT_FIELDS: Array<{
  id: string;
  key: "timeoutPrimaryMs" | "timeoutCompactMs" | "timeoutClaudeMs";
  label: string;
  hint: string;
}> = [
  {
    id: "timeout-primary-ms",
    key: "timeoutPrimaryMs",
    label: "Codex 主路由超时 (ms)",
    hint: "普通 /v1 请求与 Remote V2 的总预算。"
  },
  {
    id: "timeout-compact-ms",
    key: "timeoutCompactMs",
    label: "Codex 压缩超时 (ms)",
    hint: "Local / Remote V1 压缩请求的总预算。"
  },
  {
    id: "timeout-claude-ms",
    key: "timeoutClaudeMs",
    label: "Claude 路由超时 (ms)",
    hint: "Anthropic Messages 请求的总预算。"
  }
];

/**
 * Request deadline budgets are stored in the config file and validated by the
 * server, but previously had no Studio editor. Kept collapsed beside the route
 * form; blank/invalid values are omitted from the patch rather than sent as 0.
 */
export function TimeoutSettingsPanel({
  form,
  onFormChange
}: {
  form: ConfigFormState;
  onFormChange: Dispatch<SetStateAction<ConfigFormState>>;
}) {
  return (
    <details className="config-advanced-settings timeout-settings">
      <summary>请求超时 · 主路由 / 压缩 / Claude（毫秒）</summary>
      <p className="field-hint">
        范围 1–2147483647 ms，默认 120000 / 900000 / 900000。包含读取请求体、等待上游与协议转换；留空或非法值保存时保持当前值。
      </p>
      <div className="config-row timeout-settings-grid">
        {TIMEOUT_FIELDS.map((field) => (
          <label className="field" htmlFor={field.id} key={field.id}>
            <span className="field-label">{field.label}</span>
            <input
              id={field.id}
              type="number"
              min={1}
              max={MAX_TIMEOUT_MS}
              step={1000}
              value={form[field.key]}
              onChange={(event) =>
                onFormChange((previous) => ({
                  ...previous,
                  [field.key]: Number(event.target.value)
                }))
              }
            />
            <small>{field.hint}</small>
          </label>
        ))}
      </div>
    </details>
  );
}
