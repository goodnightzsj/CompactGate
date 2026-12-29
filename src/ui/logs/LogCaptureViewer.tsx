import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEventHandler } from "react";
import type {
  CapturePayload,
  CaptureRecord,
  CaptureResponsePayload,
  RequestLogEntry
} from "../../shared/types.js";
import {
  captureRequestDiff,
  captureResponseDiff,
  type CaptureDiffResult
} from "../../shared/capture-diff.js";
import {
  CaptureRequestError,
  captureDownloadUrl,
  fetchCaptureRecord
} from "./capture-client.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import { LogBodyContent } from "./LogBodyContent.js";

type CaptureStage =
  | "incoming_request"
  | "upstream_request"
  | "upstream_response"
  | "client_response";
type CaptureView = CaptureStage | "request_diff" | "response_diff";
type ViewState = "idle" | "loading" | "loaded" | "pending" | "absent" | "purged" | "error";

const VIEWS: Array<{ id: CaptureView; label: string }> = [
  { id: "incoming_request", label: "入站请求" },
  { id: "upstream_request", label: "上游请求" },
  { id: "upstream_response", label: "上游响应" },
  { id: "client_response", label: "客户端响应" },
  { id: "request_diff", label: "请求 Diff" },
  { id: "response_diff", label: "响应 Diff" }
];

type CaptureEntry = Pick<RequestLogEntry, "request_id" | "capture_status" | "body_status">;

export function LogCaptureViewer({ entry }: { entry: CaptureEntry }) {
  return <CaptureViewer key={entry.request_id} entry={entry} />;
}

function CaptureViewer({ entry }: { entry: CaptureEntry }) {
  const pending = useRef<AbortController | null>(null);
  const container = useRef<HTMLElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => () => pending.current?.abort(), []);
  const panelId = useId();
  const [viewState, setViewState] = useState<ViewState>("idle");
  const [capture, setCapture] = useState<CaptureRecord | null>(null);
  const [activeStage, setActiveStage] = useState<CaptureView>("incoming_request");
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => {
    pending.current?.abort();
    restoreFocus.current = false;
    setViewState(state => state === "loaded" ? state : "idle");
    setError(null);
  }, [entry.capture_status]);
  const activeDiff = useMemo(() => {
    if (!capture) return null;
    if (activeStage === "request_diff") return captureRequestDiff(capture);
    if (activeStage === "response_diff") return captureResponseDiff(capture);
    return null;
  }, [capture, activeStage]);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body) return;
    const destination = container.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], button')
      ?? container.current;
    destination?.focus();
  }, [viewState]);
  const effectiveStatus = capture && entry.capture_status !== "purged"
    ? "present"
    : viewState === "pending"
      ? "pending"
      : viewState === "purged"
        ? "purged"
        : viewState === "absent"
          ? "none"
          : entry.capture_status;

  const loadCapture = async (trigger: HTMLButtonElement) => {
    pending.current?.abort();
    restoreFocus.current = false;
    const controller = new AbortController();
    pending.current = controller;
    setViewState("loading");
    setError(null);
    try {
      const record = await fetchCaptureRecord(entry.request_id, controller.signal);
      if (controller.signal.aborted) return;
      restoreFocus.current = document.activeElement === trigger;
      setCapture(record);
      setViewState("loaded");
    } catch (loadError) {
      if (controller.signal.aborted) return;
      restoreFocus.current = document.activeElement === trigger;
      setCapture(null);
      if (loadError instanceof CaptureRequestError) {
        if (loadError.status === 202) {
          setViewState("pending");
          return;
        }
        if (loadError.status === 404) {
          setViewState("absent");
          return;
        }
        if (loadError.status === 410) {
          setViewState("purged");
          return;
        }
      }
      setError(loadError instanceof Error ? loadError.message : "抓包读取失败");
      setViewState("error");
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };

  return (
    <section ref={container} tabIndex={-1} className="log-detail-section is-wide is-capture" aria-labelledby={`${panelId}-title`}>
      <div className="log-detail-section-head log-capture-head">
        <div>
          <span className="log-detail-kicker">原始数据</span>
          <h3 id={`${panelId}-title`}>请求 / 响应抓包</h3>
        </div>
        <div className="log-capture-statuses" aria-label="正文存储状态">
          <span className={`log-capture-status is-${entry.body_status}`}>
            SQLite {bodyStatusLabel(entry.body_status)}
          </span>
          <span className={`log-capture-status is-${effectiveStatus}`}>
            抓包 {captureStatusLabel(effectiveStatus)}
          </span>
        </div>
      </div>

      {!capture && (
        <CaptureEmptyState
          status={effectiveStatus}
          viewState={viewState}
          error={error}
          onLoad={(event) => void loadCapture(event.currentTarget)}
        />
      )}

      {capture && (
        <div className="log-capture-viewer">
          <div className="log-capture-toolbar">
            <div className="log-capture-tabs" role="tablist" aria-label="抓包阶段">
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
            {effectiveStatus === "purged" ? <span role="status">原始文件已清理，当前显示已加载的副本。</span> : <a
              className="ghost-button log-capture-download"
              href={captureDownloadUrl(entry.request_id)}
              download={`compactgate-capture-${entry.request_id}.json`}
            >
              下载 JSON
            </a>}
          </div>
          <div className="log-capture-panel" id={`${panelId}-payload`} role="tabpanel" aria-labelledby={`${panelId}-tab-${activeStage}`} tabIndex={0}>
            {activeDiff && <CaptureDiffPanel diff={activeDiff} />}
            {activeStage !== "request_diff" && activeStage !== "response_diff" && (
              <CapturePayloadPanel stage={activeStage} payload={capture[activeStage]} />
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function CaptureEmptyState({
  status,
  viewState,
  error,
  onLoad
}: {
  status: RequestLogEntry["capture_status"];
  viewState: ViewState;
  error: string | null;
  onLoad: MouseEventHandler<HTMLButtonElement>;
}) {
  if (viewState === "loading") {
    return (
      <div className="log-capture-empty" role="status" aria-live="polite">
        <strong>正在读取抓包</strong>
        <span>只在当前展开项中加载原始请求与响应。</span>
        <button type="button" className="ghost-button" aria-disabled="true">
          正在读取
        </button>
      </div>
    );
  }
  if (viewState === "error") {
    return (
      <div className="log-capture-empty is-error" role="alert">
        <strong>抓包读取失败</strong>
        <span>{error ?? "未知错误"}</span>
        <button type="button" className="ghost-button" onClick={onLoad}>
          重试
        </button>
      </div>
    );
  }
  if (status === "pending") {
    return (
      <div className="log-capture-empty is-pending" role="status">
        <strong>抓包仍在写入</strong>
        <span>请求日志已生成，原始文件尚未完成关联。</span>
        <button type="button" className="ghost-button" onClick={onLoad}>
          重新检查
        </button>
      </div>
    );
  }
  if (status === "purged") {
    return (
      <div className="log-capture-empty is-purged">
        <strong>原始文件已清理</strong>
        <span>目录容量回收已删除抓包，但本条请求元数据仍完整保留。</span>
      </div>
    );
  }
  if (status === "none") {
    return (
      <div className="log-capture-empty">
        <strong>本次请求没有抓包</strong>
        <span>请求发生时抓包未启用，或文件写入没有成功。</span>
      </div>
    );
  }

  return (
    <div className="log-capture-empty">
      <strong>抓包可用</strong>
      <span>内容可能包含敏感提示词，仅在需要诊断时加载。</span>
      <button type="button" className="solid-button" onClick={onLoad}>
        查看抓包
      </button>
    </div>
  );
}

function CapturePayloadPanel({
  stage,
  payload
}: {
  stage: CaptureStage;
  payload: CapturePayload | CaptureResponsePayload | null;
}) {
  if (!payload) {
    return (
      <div className="log-capture-payload is-empty">
        客户端响应未单独缓冲；透明转发时这是正常状态。
      </div>
    );
  }

  return (
    <div className="log-capture-payload">
      <div className="log-capture-payload-meta">
        {"status" in payload && <span>HTTP {payload.status}</span>}
        <span>原始 {formatBytes(payload.body.byte_length)}</span>
        <span>已保存 {formatBytes(payload.body.captured_byte_length)}</span>
        {payload.body.truncated && <span className="is-warn">已截断</span>}
        {payload.body.text ? (
          <CopyActionButton
            className="log-capture-copy-body"
            ariaLabel="复制正文"
            idleText="复制正文"
            copiedText="已复制"
            copiedStatus="已复制正文"
            getText={() => payload.body.text ?? ""}
          />
        ) : null}
      </div>
      <details className="log-capture-headers">
        <summary>{stage.includes("response") ? "响应头" : "请求头"}</summary>
        <pre>{JSON.stringify(payload.headers, null, 2)}</pre>
      </details>
      <LogBodyContent key={stage} text={payload.body.text ?? null} />
    </div>
  );
}

export function CaptureDiffPanel({
  id,
  diff
}: {
  id?: string;
  diff: CaptureDiffResult;
}) {
  if (!diff.available) {
    return (
      <div id={id} className="log-capture-payload is-empty">
        {diff.reason === "truncated"
          ? "正文已截断，无法生成可靠的结构化 Diff。"
          : diff.reason === "unavailable"
          ? "客户端响应未完整记录，无法确认与上游等价。"
          : "正文不是有效 JSON，无法生成结构化 Diff。"}
      </div>
    );
  }

  if (diff.equivalent) {
    return (
      <div id={id} className="log-capture-payload is-empty is-equivalent">
        {diff.reason === "transparent"
          ? "客户端响应为透明转发，与上游响应等价。"
          : "未发现结构差异。"}
      </div>
    );
  }

  const limitNotice = diff.reason === "depth_limit" ? "深层内容未完整比较" : "已达到 Diff 上限";
  if (diff.truncated && diff.entries.length === 0) {
    return <div id={id} className="log-capture-payload is-empty">{limitNotice}。</div>;
  }

  return (
    <div id={id} className="log-capture-diff">
      <div className="log-capture-payload-meta">
        <span>{diff.entries.length} 项差异</span>
        {diff.truncated && <span className="is-warn">{limitNotice}</span>}
      </div>
      <div className="log-capture-diff-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">JSON Path</th>
              <th scope="col">变化</th>
              <th scope="col">之前</th>
              <th scope="col">之后</th>
            </tr>
          </thead>
          <tbody>
            {diff.entries.map((entry, index) => (
              <tr key={`${entry.path}-${entry.kind}-${index}`}>
                <td><code>{entry.path}</code></td>
                <td>
                  <span className={`log-capture-diff-kind is-${entry.kind}`}>
                    {diffKindLabel(entry.kind)}
                  </span>
                </td>
                <td><pre>{entry.before ?? "-"}</pre></td>
                <td><pre>{entry.after ?? "-"}</pre></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function captureStatusLabel(status: RequestLogEntry["capture_status"]): string {
  if (status === "pending") return "写入中";
  if (status === "present") return "可查看";
  if (status === "purged") return "已清理";
  return "未保存";
}

function bodyStatusLabel(status: RequestLogEntry["body_status"]): string {
  if (status === "present") return "有正文";
  if (status === "purged") return "已清理";
  return "仅元数据";
}

function diffKindLabel(kind: "added" | "removed" | "changed"): string {
  if (kind === "added") return "新增";
  if (kind === "removed") return "移除";
  return "变更";
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
}
