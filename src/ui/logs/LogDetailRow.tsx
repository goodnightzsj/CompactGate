import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { routeLabel } from "../../shared/route-meta.js";
import { streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { requestResultCategoryLabel } from "../../shared/result-category.js";
import {
  WEB_SEARCH_RECOVERY_PROVIDER_LABELS,
  webSearchRecoveryOutcomeLabel,
  webSearchRecoveryReasonLabel
} from "../../shared/web-search-recovery.js";
import type { ClaudeScene, LogSearchRecoveryFilter, RequestLogEntry, RequestResultCategory, StreamOutcome } from "../../shared/types.js";
import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { formatDateTime, formatDurationMs, formatMetricNumber } from "../shared/format.js";
import { errorSummary } from "../shared/api.js";
import {
  cacheCreationInputTokens,
  cacheReadInputTokens,
  cachedInputTotalTokens,
  displayInputTokens,
  displayTotalTokens,
  formatCacheHitRate,
  hasAdditiveCachedInput,
  logStatusToneClass,
  logStatusKind,
  logErrorDetail,
  totalInputTokens,
  responseModelDisplay,
  responseModelSourceLabel,
  compactionDetectionLabel,
  compactionModeClass,
  compactionModeLabel,
  codexClientDisplay,
  logPostFirstTokenMs
} from "./log-utils.js";
import { LogCaptureViewer } from "./LogCaptureViewer.js";
import { LogStoredBodyViewer } from "./LogStoredBodyViewer.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import { LogDecisionTimeline } from "./LogDecisionTimeline.js";
import { LogTimingBar } from "./LogTimingBar.js";
import { withOpenLogIdHash } from "./log-filter-url.js";
import { serializeLogDiagnostics } from "./log-diagnostics.js";
import { buildLogCurlCommand } from "./log-curl.js";
import { GENERATION_THROUGHPUT_HINT, generationThroughputLabel, outputThroughputLabel } from "./LogSummary.js";
import { hasResponseModelMismatch } from "./log-utils.js";

function CopyValue({ value }: { value: string }) {
  const [copyResult, setCopyResult] = useState("");
  const copied = copyResult === "已复制";
  const copyVersion = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    copyVersion.current++;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
  }, []);

  async function handleCopy() {
    const version = ++copyVersion.current;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    setCopyResult("正在复制…");
    try {
      if (!navigator.clipboard) throw new Error("当前浏览器不支持剪贴板");
      await navigator.clipboard.writeText(value);
      if (version !== copyVersion.current) return;
      setCopyResult("已复制");
      timerRef.current = setTimeout(() => setCopyResult(""), 1600);
    } catch (error) {
      if (version === copyVersion.current) {
        setCopyResult(`复制失败：${errorSummary(error)}。请重试，或手动选择请求 ID。`);
      }
    }
  }

  return (
    <span className="log-copy-value">
      {value}
      <button
        className={`log-copy-button ${copied ? "is-copied" : ""}`}
        type="button"
        aria-label="复制请求 ID"
        onClick={() => void handleCopy()}
      >
        {copied ? "已复制" : "复制"}
      </button>
      <span className={copyResult.startsWith("复制失败") ? "log-copy-feedback" : "visually-hidden"} role="status">{copyResult}</span>
    </span>
  );
}

function DiagnosticsCopyButton({ entry }: { entry: RequestLogEntry }) {
  return (
    <CopyActionButton
      className="log-detail-copy-diagnostics"
      ariaLabel="复制诊断摘要"
      idleText="复制诊断摘要"
      copiedText="已复制"
      copiedStatus="已复制诊断摘要"
      getText={() => serializeLogDiagnostics(entry)}
    />
  );
}

function LinkCopyButton({ requestId }: { requestId: string }) {
  return (
    <CopyActionButton
      className="log-detail-copy-link"
      ariaLabel="复制请求链接"
      idleText="复制链接"
      copiedText="已复制"
      copiedStatus="已复制链接"
      getText={() => {
        const hash = withOpenLogIdHash(window.location.hash, requestId) ?? window.location.hash;
        return `${window.location.origin}${window.location.pathname}${window.location.search}${hash}`;
      }}
    />
  );
}

function CurlCopyButton({ entry }: { entry: RequestLogEntry }) {
  return (
    <CopyActionButton
      className="log-detail-copy-curl"
      ariaLabel="复制为 cURL 命令"
      idleText="复制 cURL"
      copiedText="已复制"
      copiedStatus="已复制 cURL"
      getText={() => buildLogCurlCommand(entry, window.location.origin)}
    />
  );
}

function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return <div className="log-detail-field"><dt>{label}</dt><dd>{children}</dd></div>;
}

export function LogDetailPanel({ entry, onCollapse, onFilterHost, onFilterModel, onFilterKeyName, onFilterProfileId, onFilterOutcome, onFilterResultCategory, onFilterEndpoint, onFilterStatus, onFilterErrorSummary, onFilterSearchRecovery, onFilterScene, onPreviewRoute }: {
  entry: RequestLogEntry;
  onCollapse?: () => void;
  onFilterHost?: (host: string) => void;
  /** Filters the log list to this request's effective response model (null = unknown). */
  onFilterModel?: (model: string | null) => void;
  /** Filters the log list to this request's upstream credential label (null = unlabeled). */
  onFilterKeyName?: (keyName: string | null) => void;
  /** Filters the log list to this request's routing profile id (null = unrecorded). */
  onFilterProfileId?: (profileId: string | null) => void;
  /** Filters the log list to this request's stream outcome (null = unrecorded). */
  onFilterOutcome?: (outcome: StreamOutcome | null) => void;
  /** Filters the log list to this request's semantic result category (null = unrecorded). */
  onFilterResultCategory?: (category: RequestResultCategory | null) => void;
  /** Filters the log list to this request's display endpoint. */
  onFilterEndpoint?: (endpoint: string) => void;
  /** Filters the log list to this request's HTTP status code. */
  onFilterStatus?: (status: number) => void;
  /** Filters the log list to this request's trimmed, non-empty error summary. */
  onFilterErrorSummary?: (errorSummary: string) => void;
  /** Filters the log list to this request's search fallback trigger reason. */
  onFilterSearchRecovery?: (filter: LogSearchRecoveryFilter) => void;
  /** Filters the log list to this request's Claude scene. */
  onFilterScene?: (scene: ClaudeScene) => void;
  /** Prefills the route test form with this request and opens the routes page. */
  onPreviewRoute?: () => void;
}) {
  const hasError = logStatusKind(entry) === "error";
  const errorSummaryText = entry.error_summary?.trim() ?? "";
  const effectiveModel = entry.response_model_source === "target_fallback"
    ? entry.target_model
    : entry.response_model ?? null;
  const searchRecovery = entry.web_search_recovery ?? null;
  return (
    <div className="log-detail-panel">
      <header className="log-detail-header">
        <div className="log-detail-identity">
          <div className="log-detail-title">
            <h3>{entry.method} {entry.path}</h3>
            <span className={`log-status ${logStatusToneClass(entry)}`}>{entry.status}</span>
            <span className={`log-transport ${entry.request_type}`}>{entry.request_type}</span>
          </div>
          <div className="log-detail-request-id">
            <span>请求 ID</span><CopyValue value={entry.request_id} />
          </div>
        </div>
        <div className="log-detail-actions">
          {onPreviewRoute && (
            <button
              type="button"
              className="btn btn-sm log-detail-preview-route"
              onClick={onPreviewRoute}
              aria-label="在路由页试算此请求"
            >
              路由试算
            </button>
          )}
          {onFilterHost && entry.upstream_host && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-host"
              onClick={() => onFilterHost(entry.upstream_host)}
              aria-label={`筛选同上游 ${entry.upstream_host}`}
            >
              筛同上游
            </button>
          )}
          {onFilterModel && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-model"
              onClick={() => onFilterModel(effectiveModel)}
              aria-label={`筛选同响应模型 ${effectiveModel ?? "未识别模型"}`}
            >
              筛同模型
            </button>
          )}
          {onFilterKeyName && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-key"
              onClick={() => onFilterKeyName(entry.key_name)}
              aria-label={`筛选同上游凭据 ${entry.key_name ?? "未标注凭据"}`}
            >
              筛同凭据
            </button>
          )}
          {onFilterProfileId && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-profile"
              onClick={() => onFilterProfileId(entry.profile_id ?? null)}
              aria-label={`筛选同档案 ${entry.profile_name ?? entry.profile_id ?? "未记录档案"}`}
            >
              筛同档案
            </button>
          )}
          {onFilterOutcome && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-outcome"
              onClick={() => onFilterOutcome(entry.stream_outcome ?? null)}
              aria-label={`筛选同结果 ${streamOutcomeLabel(entry.stream_outcome ?? null)}`}
            >
              筛同结果
            </button>
          )}
          {onFilterResultCategory && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-result-category"
              onClick={() => onFilterResultCategory(entry.result_category ?? null)}
              aria-label={`筛选同结果类别 ${requestResultCategoryLabel(entry.result_category ?? null)}`}
            >
              筛同结果类别
            </button>
          )}
          {onFilterEndpoint && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-endpoint"
              onClick={() => onFilterEndpoint(entry.endpoint)}
              aria-label={`筛选同端点 ${entry.endpoint}`}
            >
              筛同端点
            </button>
          )}
          {onFilterStatus && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-status"
              onClick={() => onFilterStatus(entry.status)}
              aria-label={`筛选同状态码 ${entry.status}`}
            >
              筛同状态码
            </button>
          )}
          {onFilterErrorSummary && errorSummaryText && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-error"
              onClick={() => onFilterErrorSummary(errorSummaryText)}
              aria-label={`筛选同错误 ${errorSummaryText}`}
            >
              筛同错误
            </button>
          )}
          {onFilterScene && entry.claude_scene && (
            <button
              type="button"
              className="btn btn-sm log-detail-filter-scene"
              onClick={() => onFilterScene(entry.claude_scene!)}
              aria-label={`筛选同 Claude 场景 ${CLAUDE_SCENE_LABELS[entry.claude_scene]}`}
            >
              筛同场景
            </button>
          )}
          <CurlCopyButton entry={entry} />
          <LinkCopyButton requestId={entry.request_id} />
          <DiagnosticsCopyButton entry={entry} />
          {onCollapse && <button className="log-detail-close" type="button" onClick={onCollapse}>
            收起详情 <span aria-hidden="true">⌃</span>
          </button>}
        </div>
      </header>

      <dl className="log-detail-summary" aria-label="请求摘要">
        <div><dt>总耗时</dt><dd>{formatDurationMs(entry.duration_ms)}</dd></div>
        <div><dt>首响应</dt><dd>{formatDurationMs(entry.first_token_ms)}</dd></div>
        <div><dt>首响应后</dt><dd>{formatDurationMs(logPostFirstTokenMs(entry))}</dd></div>
        <div><dt>Token</dt><dd>{formatMetricNumber(displayTotalTokens(entry))}</dd></div>
        <div><dt>缓存命中</dt><dd>{formatCacheHitRate(entry)}</dd></div>
        <div><dt>生成速度</dt><dd>{generationThroughputLabel(entry)}</dd></div>
      </dl>

      <LogTimingBar entry={entry} />

      {hasError && <section className="log-detail-error" aria-label="错误信息">
        <div className="log-detail-error-head">
          <strong>请求异常</strong>
          <CopyActionButton
            className="log-detail-copy-error"
            ariaLabel="复制错误信息"
            idleText="复制错误"
            copiedText="已复制"
            copiedStatus="已复制错误信息"
            getText={() => logErrorDetail(entry)}
          />
        </div>
        <p>{logErrorDetail(entry)}</p>
      </section>}

      <LogDecisionTimeline trace={entry.decision_trace} />

      {searchRecovery && (
        <section className="log-detail-section log-detail-search-recovery" aria-label="搜索回退">
          <div className="log-detail-section-head">
            <h3>搜索回退</h3>
            <span className="log-detail-note">{webSearchRecoveryOutcomeLabel(searchRecovery.outcome)}</span>
            {onFilterSearchRecovery && (
              <button
                type="button"
                className="btn btn-sm log-detail-filter-search-recovery"
                onClick={() => onFilterSearchRecovery(searchRecovery.reason)}
                aria-label={`筛选同搜索回退原因 ${webSearchRecoveryReasonLabel(searchRecovery.reason)}`}
              >
                筛同回退原因
              </button>
            )}
          </div>
          <dl className="log-detail-fields">
            <DetailField label="触发原因">{webSearchRecoveryReasonLabel(searchRecovery.reason)}</DetailField>
            <DetailField label="回退结果">{webSearchRecoveryOutcomeLabel(searchRecovery.outcome)}</DetailField>
            <DetailField label="原生状态">{searchRecovery.native_status ?? "—"}</DetailField>
            <DetailField label="MCP 提供方">
              {searchRecovery.providers.length > 0
                ? searchRecovery.providers.map((provider) => WEB_SEARCH_RECOVERY_PROVIDER_LABELS[provider] ?? provider).join(" → ")
                : "未使用"}
            </DetailField>
            <DetailField label="MCP 搜索次数">{searchRecovery.searches}</DetailField>
            <DetailField label="模型轮次">{searchRecovery.model_rounds}</DetailField>
            {searchRecovery.native_error && <DetailField label="原生错误">{searchRecovery.native_error}</DetailField>}
          </dl>
        </section>
      )}

      <section className="log-detail-performance" aria-label="性能">
        <dl className="log-detail-metrics">
          <DetailField label="首响应（首个数据块）">{formatDurationMs(entry.first_token_ms)}</DetailField>
          <DetailField label="总耗时">{formatDurationMs(entry.duration_ms)}</DetailField>
          <DetailField label="首响应后（总耗时 − 首响应）">{formatDurationMs(logPostFirstTokenMs(entry))}</DetailField>
          <DetailField label="生成速度">{generationThroughputLabel(entry)}</DetailField>
          <DetailField label="平均输出吞吐">{outputThroughputLabel(entry)}</DetailField>
        </dl>
        <p className="log-detail-note">{GENERATION_THROUGHPUT_HINT} 平均吞吐 = 输出 Token / 总耗时，包含等待，非纯生成速度。</p>
      </section>

      <section className="log-detail-section" aria-label="路由与模型">
        <div className="log-detail-section-head">
          <h3>路由与模型</h3>
          <span className={`route-chip ${entry.route}`}>{routeLabel(entry.route)}</span>
        </div>
        <dl className="log-detail-fields">
          <DetailField label="源模型">{entry.source_model ?? "-"}</DetailField>
          <DetailField label="目标模型">{entry.target_model ?? entry.source_model ?? "-"}</DetailField>
          <DetailField label="有效响应模型">
            <strong className="log-detail-model">{responseModelDisplay(entry)}</strong>
          </DetailField>
          <DetailField label="上游声明模型">{entry.response_model ?? "未声明"}</DetailField>
          <DetailField label="模型来源">
            {responseModelSourceLabel(entry)}
            {hasResponseModelMismatch(entry) && <span className="log-detail-mismatch">响应声明不同</span>}
          </DetailField>
          <DetailField label="上游 Host">{entry.upstream_host}</DetailField>
          <DetailField label="上游凭据标签">{entry.key_name ?? "—"}</DetailField>
          <DetailField label="档案">{entry.profile_name ?? entry.profile_id ?? "—"}</DetailField>
          {entry.claude_scene && <DetailField label="Claude 场景">
            <span className="protocol-chip">{CLAUDE_SCENE_LABELS[entry.claude_scene]}</span>
          </DetailField>}
          <DetailField label="端点">{entry.endpoint}</DetailField>
          <DetailField label="推理强度">{entry.reasoning_effort ?? "无"}</DetailField>
          {entry.compaction_mode && <DetailField label="压缩模式">
            <span className={`protocol-chip ${compactionModeClass(entry.compaction_mode)}`}>{compactionModeLabel(entry.compaction_mode)}</span>
          </DetailField>}
          {entry.compaction_detection_source && <DetailField label="判定来源">{compactionDetectionLabel(entry)}</DetailField>}
        </dl>
      </section>

      <section className="log-detail-section" aria-label="Token 明细">
        <div className="log-detail-section-head">
          <h3>Token 明细 <span className="log-detail-total">{formatMetricNumber(displayTotalTokens(entry))}</span></h3>
          <span className="log-detail-note">{formatCacheHitRate(entry)} 缓存命中</span>
        </div>
        <dl className="log-detail-fields is-token-fields">
          <DetailField label="输入">{formatMetricNumber(displayInputTokens(entry))}</DetailField>
          <DetailField label="输出">{formatMetricNumber(entry.output_tokens)}</DetailField>
          <DetailField label={hasAdditiveCachedInput(entry) ? "缓存读取" : "缓存输入"}>
            {formatMetricNumber(cacheReadInputTokens(entry))}
          </DetailField>
          {cacheCreationInputTokens(entry) !== null && <DetailField label="缓存写入">
            {formatMetricNumber(cacheCreationInputTokens(entry))}
          </DetailField>}
          {hasAdditiveCachedInput(entry) && <DetailField label="缓存合计">
            {formatMetricNumber(cachedInputTotalTokens(entry))}
          </DetailField>}
          <DetailField label="总输入">{formatMetricNumber(totalInputTokens(entry))}</DetailField>
          <DetailField label="缓存输出">{formatMetricNumber(entry.cached_output_tokens)}</DetailField>
          <DetailField label="推理">{formatMetricNumber(entry.reasoning_tokens)}</DetailField>
          <DetailField label="原始总量">{formatMetricNumber(entry.stored_total_tokens === undefined ? entry.total_tokens : entry.stored_total_tokens)}</DetailField>
        </dl>
      </section>

      <details className="log-detail-diagnostics">
        <summary>传输与客户端 <span>时间、流状态与请求上下文</span></summary>
        <dl className="log-detail-fields">
          <DetailField label="开始时间">{formatDateTime(entry.time)}</DetailField>
          <DetailField label="完成时间">{formatDateTime(entry.completed_at)}</DetailField>
          <DetailField label="首有效输出（请求起算）">{formatDurationMs(entry.generation_sample?.first_output_ms ?? null)}</DetailField>
          <DetailField label="生成采样耗时">{formatDurationMs(entry.generation_sample?.duration_ms ?? null)}</DetailField>
          <DetailField label="采样输出（非另计用量）">{formatMetricNumber(entry.generation_sample?.output_tokens ?? null)}</DetailField>
          <DetailField label="上游状态">{entry.upstream_status ?? "-"}</DetailField>
          <DetailField label="流完成">{entry.stream_terminal_event ?? "-"}</DetailField>
          <DetailField label="断开阶段">{entry.client_disconnect_phase ?? "none"}</DetailField>
          <DetailField label="流结果">{entry.stream_outcome ?? "-"}</DetailField>
          <DetailField label="结果类别">{entry.result_category ? `${requestResultCategoryLabel(entry.result_category)} · ${entry.result_category}` : "未记录类别"}</DetailField>
          <DetailField label="超大流事件">{entry.stream_oversized_event_count ?? 0}</DetailField>
          <DetailField label="响应缓冲">{entry.upstream_response_truncated ? "已截断" : "完整"}</DetailField>
          {entry.codex_client && <DetailField label="Codex 客户端">{codexClientDisplay(entry)}</DetailField>}
          <DetailField label="User Agent">{entry.user_agent ?? "-"}</DetailField>
          <DetailField label="请求摘要">{entry.request_summary ?? "无"}</DetailField>
          {entry.compact_response_normalized && <DetailField label="Compact 响应替换">
            {entry.compact_response_normalize_reason ?? "normalized"}
            {" / "}
            {entry.compact_response_synthetic_source ?? "unknown"}
          </DetailField>}
        </dl>
      </details>

      <LogStoredBodyViewer entry={entry} />
      <LogCaptureViewer entry={entry} />
    </div>
  );
}
