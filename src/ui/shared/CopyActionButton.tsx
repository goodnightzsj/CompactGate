import { useEffect, useRef, useState } from "react";
import { errorSummary } from "./api.js";

/**
 * Copy button shared by the log detail actions, raw-body viewers and the
 * analytics view links. It shows "copied" feedback for 1.6 seconds and
 * announces failures to assistive tech.
 */
export function CopyActionButton({ className, ariaLabel, idleText, copiedText, copiedStatus, getText }: {
  className: string;
  ariaLabel: string;
  idleText: string;
  copiedText: string;
  /** Feedback shown to assistive tech and used as the "copied" marker. */
  copiedStatus: string;
  getText: () => string;
}) {
  const [status, setStatus] = useState("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);
  async function copy() {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    try {
      if (!navigator.clipboard) throw new Error("当前浏览器不支持剪贴板");
      await navigator.clipboard.writeText(getText());
      setStatus(copiedStatus);
      timerRef.current = setTimeout(() => setStatus(""), 1600);
    } catch (error) {
      setStatus(`复制失败：${errorSummary(error)}`);
    }
  }
  const copied = status === copiedStatus;
  return (
    <button
      type="button"
      className={`btn btn-sm ${className} ${copied ? "is-copied" : ""}`}
      onClick={() => void copy()}
      aria-label={ariaLabel}
    >
      {copied ? copiedText : idleText}
      <span className={status.startsWith("复制失败") ? "copy-action-feedback" : "visually-hidden"} role="status">{status}</span>
    </button>
  );
}
