import { useEffect, useRef, useState, type FormEvent } from "react";
import type { LogFilterState } from "./log-filter-url.js";
import {
  createLogSavedView,
  LOG_VIEW_NAME_MAX,
  LOG_VIEWS_MAX,
  logViewSummary,
  readLogViews,
  writeLogViews,
  type LogSavedView
} from "./log-views.js";

/**
 * Named log filter views kept in this browser's localStorage. A view stores
 * the canonical filter state (the same vocabulary as the shareable URL), so
 * applying one reproduces the exact investigation.
 */
export function LogSavedViews({
  filters,
  hasActiveFilters,
  onApply
}: {
  filters: LogFilterState;
  hasActiveFilters: boolean;
  onApply: (view: LogSavedView) => void;
}) {
  const [views, setViews] = useState<LogSavedView[]>(() => readLogViews());
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [storageError, setStorageError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (naming) inputRef.current?.focus();
  }, [naming]);

  function persist(next: LogSavedView[]) {
    setViews(next);
    setStorageError(writeLogViews(next) ? null : "无法写入浏览器存储，视图仅在当前页面有效。");
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const view = createLogSavedView(trimmed, filters);
    // Saving under an existing name replaces that view instead of duplicating it.
    persist([...views.filter((existing) => existing.name !== view.name), view].slice(-LOG_VIEWS_MAX));
    setNaming(false);
    setName("");
  }

  function cancelNaming() {
    setNaming(false);
    setName("");
  }

  return (
    <div className="logs-saved-views" role="group" aria-label="已保存的筛选视图">
      {views.length > 0 && <span className="logs-saved-views-label">已存视图</span>}
      {views.map((view) => (
        <span className="logs-saved-view" key={view.id}>
          <button
            type="button"
            className="logs-saved-view-apply"
            title={logViewSummary(view.filters)}
            onClick={() => onApply(view)}
          >
            {view.name}
          </button>
          <button
            type="button"
            className="logs-saved-view-remove"
            aria-label={`删除视图 ${view.name}`}
            onClick={() => persist(views.filter((existing) => existing.id !== view.id))}
          >
            ×
          </button>
        </span>
      ))}
      {naming ? (
        <form className="logs-saved-view-form" onSubmit={submit}>
          <input
            ref={inputRef}
            className="logs-saved-view-input"
            type="text"
            value={name}
            maxLength={LOG_VIEW_NAME_MAX}
            placeholder="视图名称"
            aria-label="视图名称"
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                cancelNaming();
              }
            }}
          />
          <button type="submit" className="btn btn-sm logs-saved-view-submit" disabled={!name.trim()}>保存</button>
          <button type="button" className="btn btn-sm logs-saved-view-cancel" onClick={cancelNaming}>取消</button>
        </form>
      ) : (
        <button
          type="button"
          className="btn btn-sm logs-saved-view-save"
          disabled={!hasActiveFilters}
          title={hasActiveFilters ? "把当前筛选保存为视图" : "先设置筛选条件再保存视图"}
          onClick={() => { setName(""); setNaming(true); }}
        >
          保存当前筛选
        </button>
      )}
      {storageError && <span className="logs-saved-view-error" role="status">{storageError}</span>}
    </div>
  );
}
