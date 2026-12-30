import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import type { LogFilterState } from "./log-filter-url.js";
import {
  createLogSavedView,
  LOG_VIEW_NAME_MAX,
  LOG_VIEWS_MAX,
  logViewFiltersFromState,
  logViewMatchesFilters,
  logViewSummary,
  mergeImportedLogViews,
  parseLogViewsImport,
  readLogViews,
  serializeLogViews,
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
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameName, setRenameName] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [importFeedback, setImportFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const matchedView = views.find((view) => logViewMatchesFilters(view, filters)) ?? null;
  const matchedViewId = matchedView?.id ?? null;
  const activeView = matchedView ?? views.find((view) => view.id === activeViewId) ?? null;
  const activeViewModified = Boolean(activeView && !matchedView);

  useEffect(() => {
    if (matchedViewId) setActiveViewId(matchedViewId);
  }, [matchedViewId]);

  useEffect(() => {
    if (naming) inputRef.current?.focus();
  }, [naming]);

  useEffect(() => {
    if (renamingId) renameInputRef.current?.focus();
  }, [renamingId]);

  function persist(next: LogSavedView[]) {
    setViews(next);
    setStorageError(writeLogViews(next) ? null : "无法写入浏览器存储，视图仅在当前页面有效。");
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const existing = views.find((view) => view.name === trimmed);
    const view = existing
      ? { ...existing, filters: logViewFiltersFromState(filters) }
      : createLogSavedView(trimmed, filters);
    // Saving under an existing name replaces that view instead of duplicating it.
    persist([...views.filter((existingView) => existingView.name !== view.name), view].slice(-LOG_VIEWS_MAX));
    setActiveViewId(view.id);
    setNaming(false);
    setName("");
  }

  function updateView(id: string) {
    persist(views.map((view) => view.id === id
      ? { ...view, filters: logViewFiltersFromState(filters) }
      : view));
  }

  function removeView(id: string) {
    if (activeViewId === id) setActiveViewId(null);
    persist(views.filter((existing) => existing.id !== id));
  }

  function cancelNaming() {
    setNaming(false);
    setName("");
  }

  function startRename(view: LogSavedView) {
    setNaming(false);
    setName("");
    setRenamingId(view.id);
    setRenameName(view.name);
    setRenameError(null);
    setImportFeedback(null);
  }

  function cancelRename() {
    setRenamingId(null);
    setRenameName("");
    setRenameError(null);
  }

  function submitRename(event: FormEvent, id: string) {
    event.preventDefault();
    const trimmed = renameName.trim();
    if (!trimmed) {
      setRenameError("视图名称不能为空。");
      return;
    }
    if (views.some((view) => view.id !== id && view.name === trimmed)) {
      setRenameError("已存在同名视图。");
      return;
    }
    persist(views.map((view) => view.id === id ? { ...view, name: trimmed } : view));
    cancelRename();
  }

  function exportViews() {
    if (views.length === 0) return;
    const blob = new Blob([`${serializeLogViews(views)}\n`], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `compactgate-log-views-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    link.click();
    URL.revokeObjectURL(url);
    setImportFeedback({ tone: "ok", text: `已导出 ${views.length} 个日志视图。` });
  }

  async function importViews(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const { views: imported, skipped } = parseLogViewsImport(await file.text());
      if (imported.length === 0) {
        setImportFeedback({ tone: "error", text: "导入文件中没有可用的视图。" });
        return;
      }
      const result = mergeImportedLogViews(views, imported);
      persist(result.views);
      setImportFeedback({
        tone: "ok",
        text: `已导入 ${result.added} 个新视图${result.replaced > 0 ? `，覆盖 ${result.replaced} 个同名视图` : ""}${skipped > 0 ? `，忽略 ${skipped} 条无效记录` : ""}。`
      });
    } catch (error) {
      setImportFeedback({
        tone: "error",
        text: `导入视图失败：${error instanceof Error ? error.message : "未知错误"}`
      });
    }
  }

  return (
    <div className="logs-saved-views" role="group" aria-label="已保存的筛选视图">
      {views.length > 0 && <span className="logs-saved-views-label">已存视图</span>}
      {views.map((view) => {
        const isActive = logViewMatchesFilters(view, filters);
        const isModified = activeView?.id === view.id && activeViewModified;
        if (renamingId === view.id) {
          return (
            <form
              className="logs-saved-view-form logs-saved-view-rename-form"
              key={view.id}
              onSubmit={(event) => submitRename(event, view.id)}
            >
              <input
                ref={renameInputRef}
                className="logs-saved-view-input"
                type="text"
                value={renameName}
                maxLength={LOG_VIEW_NAME_MAX}
                aria-label={`重命名视图 ${view.name}`}
                onChange={(event) => {
                  setRenameName(event.target.value);
                  setRenameError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancelRename();
                  }
                }}
              />
              <button type="submit" className="btn btn-sm logs-saved-view-submit" disabled={!renameName.trim()}>保存</button>
              <button type="button" className="btn btn-sm logs-saved-view-cancel" onClick={cancelRename}>取消</button>
              {renameError && <span className="logs-saved-view-error" role="alert">{renameError}</span>}
            </form>
          );
        }
        return (
          <span
            className={`logs-saved-view${isActive ? " is-active" : ""}${isModified ? " is-modified" : ""}`}
            key={view.id}
          >
            <button
              type="button"
              className="logs-saved-view-apply"
              aria-pressed={isActive}
              title={logViewSummary(view.filters)}
              onClick={() => {
                setActiveViewId(view.id);
                onApply(view);
              }}
            >
              {view.name}
            </button>
            {isModified && (
              <button
                type="button"
                className="logs-saved-view-update"
                aria-label={`用当前筛选更新视图 ${view.name}`}
                title="用当前筛选更新此视图"
                onClick={() => updateView(view.id)}
              >
                更新
              </button>
            )}
            <button
              type="button"
              className="logs-saved-view-rename"
              aria-label={`重命名视图 ${view.name}`}
              title="重命名视图"
              onClick={() => startRename(view)}
            >
              ✎
            </button>
            <button
              type="button"
              className="logs-saved-view-remove"
              aria-label={`删除视图 ${view.name}`}
              onClick={() => removeView(view.id)}
            >
              ×
            </button>
          </span>
        );
      })}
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
          onClick={() => { setRenamingId(null); setRenameError(null); setName(""); setNaming(true); }}
        >
          保存当前筛选
        </button>
      )}
      <button
        type="button"
        className="btn btn-sm logs-saved-view-export"
        disabled={views.length === 0}
        title={views.length > 0 ? "导出全部已保存视图为 JSON 文件" : "暂无可导出的视图"}
        onClick={exportViews}
      >
        导出视图
      </button>
      <button
        type="button"
        className="btn btn-sm logs-saved-view-import"
        title="从 JSON 文件导入视图；同名视图会覆盖筛选"
        onClick={() => importInputRef.current?.click()}
      >
        导入视图
      </button>
      <input
        ref={importInputRef}
        className="visually-hidden"
        type="file"
        accept="application/json,.json"
        aria-label="导入日志视图文件"
        onChange={(event) => void importViews(event)}
      />
      {importFeedback && (
        <span className={`logs-saved-view-feedback is-${importFeedback.tone}`} role={importFeedback.tone === "error" ? "alert" : "status"}>
          {importFeedback.text}
        </span>
      )}
      {storageError && <span className="logs-saved-view-error" role="status">{storageError}</span>}
    </div>
  );
}
