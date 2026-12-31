import { useId } from "react";
import {
  DEFAULT_ADMISSION_POLICY,
  MAX_ADMISSION_IN_FLIGHT,
  MAX_ADMISSION_PENDING,
  MAX_ADMISSION_WAIT_MS
} from "../../shared/admission.js";
import type { AdmissionFormState } from "./types.js";

/**
 * Compact editor for one optional per-key admission limit. The draft is
 * validated and persisted by the server like every other key field.
 */
export function AdmissionEditor({
  label,
  value,
  onChange
}: {
  label: string;
  value: AdmissionFormState | null;
  onChange: (value: AdmissionFormState | null) => void;
}) {
  const id = useId();
  const enabled = value !== null;
  const current = value ?? {
    maxInFlight: DEFAULT_ADMISSION_POLICY.max_in_flight,
    maxPending: DEFAULT_ADMISSION_POLICY.max_pending,
    maxWaitMs: DEFAULT_ADMISSION_POLICY.max_wait_ms
  };
  const display = (input: number | "") => (input === "" || Number.isNaN(input) ? "" : input);
  const parse = (raw: string): number | "" => (raw === "" ? "" : Number(raw));
  return (
    <div className="model-access-editor admission-editor">
      <label className="model-access-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => onChange(event.target.checked ? { ...current } : null)}
        />
        <span>{label}</span>
      </label>
      {enabled && (
        <div className="admission-fields">
          <label htmlFor={`${id}-in-flight`}>
            <span>最大并发</span>
            <input
              id={`${id}-in-flight`}
              aria-label={`${label}最大并发`}
              type="number"
              min={1}
              max={MAX_ADMISSION_IN_FLIGHT}
              step={1}
              value={display(current.maxInFlight)}
              onChange={(event) => onChange({ ...current, maxInFlight: parse(event.target.value) })}
            />
          </label>
          <label htmlFor={`${id}-pending`}>
            <span>最大等待数</span>
            <input
              id={`${id}-pending`}
              aria-label={`${label}最大等待数`}
              type="number"
              min={0}
              max={MAX_ADMISSION_PENDING}
              step={1}
              value={display(current.maxPending)}
              onChange={(event) => onChange({ ...current, maxPending: parse(event.target.value) })}
            />
          </label>
          <label htmlFor={`${id}-wait`}>
            <span>最长等待（毫秒）</span>
            <input
              id={`${id}-wait`}
              aria-label={`${label}最长等待毫秒`}
              type="number"
              min={0}
              max={MAX_ADMISSION_WAIT_MS}
              step={100}
              value={display(current.maxWaitMs)}
              onChange={(event) => onChange({ ...current, maxWaitMs: parse(event.target.value) })}
            />
          </label>
          <p className="field-hint">仅限制本地同时发往这把密钥的请求；满额后按到达顺序等待，队列满或等待/请求预算耗尽即拒绝。这是本地准入，不是上游限流。</p>
        </div>
      )}
    </div>
  );
}
