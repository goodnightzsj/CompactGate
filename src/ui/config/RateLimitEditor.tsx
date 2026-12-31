import { useId } from "react";
import {
  DEFAULT_RATE_LIMIT_POLICY,
  MAX_RATE_LIMIT_REQUESTS,
  MAX_RATE_LIMIT_WINDOW_MS,
  MIN_RATE_LIMIT_WINDOW_MS
} from "../../shared/rate-limit.js";
import type { RateLimitFormState } from "./types.js";

/**
 * Compact editor for one optional per-key sliding-window request limit. The
 * draft is validated and persisted by the server like every other key field.
 */
export function RateLimitEditor({
  label,
  value,
  onChange
}: {
  label: string;
  value: RateLimitFormState | null;
  onChange: (value: RateLimitFormState | null) => void;
}) {
  const id = useId();
  const enabled = value !== null;
  const current = value ?? {
    maxRequests: DEFAULT_RATE_LIMIT_POLICY.max_requests,
    windowMs: DEFAULT_RATE_LIMIT_POLICY.window_ms
  };
  const display = (input: number | "") => (input === "" || Number.isNaN(input) ? "" : input);
  const parse = (raw: string): number | "" => (raw === "" ? "" : Number(raw));
  return (
    <div className="model-access-editor rate-limit-editor">
      <label className="model-access-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => onChange(event.target.checked ? { ...current } : null)}
        />
        <span>{label}</span>
      </label>
      {enabled && (
        <div className="rate-limit-fields">
          <label htmlFor={`${id}-requests`}>
            <span>窗口内最多请求数</span>
            <input
              id={`${id}-requests`}
              aria-label={`${label}窗口内最多请求数`}
              type="number"
              min={1}
              max={MAX_RATE_LIMIT_REQUESTS}
              step={1}
              value={display(current.maxRequests)}
              onChange={(event) => onChange({ ...current, maxRequests: parse(event.target.value) })}
            />
          </label>
          <label htmlFor={`${id}-window`}>
            <span>窗口时长（毫秒）</span>
            <input
              id={`${id}-window`}
              aria-label={`${label}窗口时长毫秒`}
              type="number"
              min={MIN_RATE_LIMIT_WINDOW_MS}
              max={MAX_RATE_LIMIT_WINDOW_MS}
              step={1000}
              value={display(current.windowMs)}
              onChange={(event) => onChange({ ...current, windowMs: parse(event.target.value) })}
            />
          </label>
          <p className="field-hint">滑动窗口内最多放行这么多次请求；超限直接返回本地 429，不发送到上游、不计入上游健康。</p>
        </div>
      )}
    </div>
  );
}
