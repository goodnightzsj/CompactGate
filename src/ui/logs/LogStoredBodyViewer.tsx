import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { RequestLogEntry, StoredLogBodies } from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import { LogBodyContent } from "./LogBodyContent.js";

type StoredBodyStage = "incoming_request" | "upstream_request" | "upstream_response" | "client_response";
type StoredBodyKey =
  | "incoming_request_body"
  | "upstream_request_body"
  | "upstream_response_body"
  | "client_response_body";

const VIEWS: Array<{ id: StoredBodyStage; key: StoredBodyKey; label: string }> = [
  { id: "incoming_request", key: "incoming_request_body", label: "入站请求" },
  { id: "upstream_request", key: "upstream_request_body", label: "上游请求" },
  { id: "upstream_response", key: "upstream_response_body", label: "上游响应" },
  { id: "client_response", key: "client_response_body", label: "客户端响应" }
];

type ViewState = "idle" | "loading" | "loaded" | "error";
type StoredBodyEntry = Pick<RequestLogEntry, "request_id" | "body_status">;

/**
 * On-demand viewer for the bodies `logging.persist_body` keeps in SQLite. List
 * and by-ID responses never carry bodies, so nothing is loaded until the user
 * asks; the content may include prompts and is treated like the capture viewer.
 */
export function LogStoredBodyViewer({ entry }: { entry: StoredBodyEntry }) {
  if (entry.body_status !== "present") return null;
  return <StoredBodyViewer key={entry.request_id} entry={entry} />;
}

function StoredBodyViewer({ entry }: { entry: StoredBodyEntry }) {
  const pending = useRef<AbortController | null>(null);
  const container = useRef<HTMLElement>(null);
  const restoreFocus = useRef(false);
  const panelId = useId();
  const [viewState, setViewState] = useState<ViewState>("idle");
  const [bodies, setBodies] = useState<StoredLogBodies | null>(null);
  const [activeStage, setActiveStage] = useState<StoredBodyStage>("incoming_request");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => pending.current?.abort(), []);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body) return;
    const destination = container.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], button')
      ?? container.current;
    destination?.focus();
  }, [viewState]);

  const load = async (trigger: HTMLButtonElement) => {
    pending.current?.abort();
    restoreFocus.current = false;
    const controller = new AbortController();
    pending.current = controller;
    setViewState("loading");
    setError(null);
    try {
      const payload = await api<StoredLogBodies>(
        `/api/logs/${encodeURIComponent(entry.request_id)}/body`,
        { signal: controller.signal }
      );
      if (controller.signal.aborted) return;
      restoreFocus.current = document.activeElement === trigger;
      setBodies(payload);
      setViewState("loaded");
    } catch (loadError) {
      if (controller.signal.aborted) return;
      restoreFocus.current = document.activeElement === trigger;
      setBodies(null);
      setError(errorSummary(loadError));
      setViewState("error");
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };

  const active = VIEWS.find((view) => view.id === activeStage) ?? VIEWS[0];
  const text = bodies ? bodies[active.key] : null;

  return (
    <section ref={container} tabIndex={-1} className="log-detail-section is-wide is-capture log-stored-body" aria-labelledby={`${panelId}-title`}>
      <div className="log-detail-section-head log-capture-head">
        <div>
          <span className="log-detail-kicker">原始数据</span>
          <h3 id={`${panelId}-title`}>SQLite 正文</h3>
        </div>
      </div>

      {viewState !== "loaded" && (
        <div className={viewState === "error" ? "log-capture-empty is-error" : "log-capture-empty"} role={viewState === "error" ? "alert" : undefined}>
          {viewState === "error" ? (
            <>
              <strong>正文读取失败</strong>
              <span>{error ?? "未知错误"}</span>
              <button type="button" className="ghost-button" onClick={(event) => void load(event.currentTarget)}>
                重试
              </button>
            </>
          ) : viewState === "loading" ? (
            <>
              <strong>正在读取 SQLite 正文</strong>
              <span>只在当前展开项中按需加载。</span>
              <button type="button" className="ghost-button" aria-disabled="true">
                正在读取
              </button>
            </>
          ) : (
            <>
              <strong>SQLite 正文可用</strong>
              <span>内容可能包含敏感提示词，仅在需要诊断时加载。</span>
              <button type="button" className="solid-button" onClick={(event) => void load(event.currentTarget)}>
                查看 SQLite 正文
              </button>
            </>
          )}
        </div>
      )}

      {viewState === "loaded" && bodies && (
        <div className="log-capture-viewer">
          <div className="log-capture-toolbar">
            <div className="log-capture-tabs" role="tablist" aria-label="SQLite 正文阶段">
              {VIEWS.map((stage, index) => (
                <button
                  key={stage.id}
                  type="button"
                  role="tab"
                  id={`${panelId}-tab-${stage.id}`}
                  tabIndex={activeStage === stage.id ? 0 : -1}
                  aria-selected={activeStage === stage.id}
                  aria-controls={`${panelId}-payload`}
                  className={activeStage === stage.id ? "is-active" : ""}
                  onClick={() => setActiveStage(stage.id)}
                  onKeyDown={(event) => {
                    let next: number;
                    switch (event.key) {
                      case "ArrowLeft": next = (index + VIEWS.length - 1) % VIEWS.length; break;
                      case "ArrowRight": next = (index + 1) % VIEWS.length; break;
                      case "Home": next = 0; break;
                      case "End": next = VIEWS.length - 1; break;
                      default: return;
                    }
                    event.preventDefault();
                    setActiveStage(VIEWS[next].id);
                    document.getElementById(`${panelId}-tab-${VIEWS[next].id}`)?.focus();
                  }}
                >
                  {stage.label}
                </button>
              ))}
            </div>
          </div>
          <div className="log-capture-panel" id={`${panelId}-payload`} role="tabpanel" aria-labelledby={`${panelId}-tab-${activeStage}`} tabIndex={0}>
            <div className="log-capture-payload">
              <div className="log-capture-payload-meta">
                <span>{text === null ? "未记录" : `${text.length} 字符`}</span>
                {text !== null && text.length > 0 && (
                  <>
                    <CopyActionButton
                      className="log-capture-copy-body"
                      ariaLabel="复制 SQLite 正文"
                      idleText="复制正文"
                      copiedText="已复制"
                      copiedStatus="已复制正文"
                      getText={() => text}
                    />
                    <button
                      type="button"
                      className="ghost-button log-capture-download-body"
                      aria-label="下载当前阶段 SQLite 正文"
                      onClick={() => downloadStoredBody(entry.request_id, activeStage, text)}
                    >
                      下载正文
                    </button>
                  </>
                )}
              </div>
              <LogBodyContent key={activeStage} text={text} />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function downloadStoredBody(requestId: string, stage: StoredBodyStage, text: string): void {
  const safeId = requestId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `compactgate-body-${safeId}-${stage}.txt`;
  link.click();
  URL.revokeObjectURL(url);
}
