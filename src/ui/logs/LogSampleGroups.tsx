import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ClaudeScene, RequestLogEntry, StreamOutcome, WebSearchRecoveryReason } from "../../shared/types.js";
import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { generationTokensPerSecond } from "../../shared/generation-metrics.js";
import { routeLabel } from "../../shared/route-meta.js";
import { streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { matchesWebSearchRecovery, webSearchRecoveryReasonLabel } from "../../shared/web-search-recovery.js";
import { formatGenerationSpeed } from "../analytics/analytics-data.js";
import { profileRowLabel, type AnalyticsProfileOption } from "../analytics/AnalyticsShared.js";
import { formatDurationMs, formatShortDateTime } from "../shared/format.js";
import { csvDocument, downloadCsv } from "../shared/csv.js";
import { logPostFirstTokenMs, logStatusKind } from "./log-utils.js";
import { readLogSamplePreferences, writeLogSamplePreferences, type LogSampleGroupDimension, type LogSampleGroupOrder } from "./log-sample-prefs.js";
export type { LogSampleGroupDimension } from "./log-sample-prefs.js";

export interface LogSampleRecentResult {
  request_id: string;
  success: boolean;
  time: string;
  status: number;
  duration_ms: number;
}

export interface LogSampleGroup {
  key: string;
  dimension: LogSampleGroupDimension;
  host: string;
  credential: string | null;
  model: string | null;
  route: RequestLogEntry["route"] | null;
  profile_id: string | null;
  profile_name: string | null;
  endpoint: string | null;
  status_code: number | null;
  outcome: StreamOutcome | null;
  error_summary: string | null;
  scene: ClaudeScene | null;
  search_recovery: WebSearchRecoveryReason | null;
  count: number;
  success: number;
  durationTotal: number;
  firstTokenTotal: number;
  firstTokenCount: number;
  postFirstTokenTotal: number;
  postFirstTokenCount: number;
  generationTotal: number;
  generationCount: number;
  recent: LogSampleRecentResult[];
}

export function buildLogSampleGroups(
  logs: RequestLogEntry[],
  dimension: LogSampleGroupDimension = "identity"
): LogSampleGroup[] {
  const groups = new Map<string, LogSampleGroup>();
  for (const entry of logs) {
    const model = entry.target_model ?? entry.source_model;
    const profileId = entry.profile_id ?? null;
    const endpoint = entry.endpoint?.trim() || null;
    const errorSummary = entry.error_summary?.trim() || null;
    const scene = entry.claude_scene ?? null;
    // Only records the server filter would accept drill down to a reason.
    const recoveryReason = matchesWebSearchRecovery(entry.web_search_recovery, "any")
      ? entry.web_search_recovery!.reason
      : null;
    const key = dimension === "identity"
      ? JSON.stringify([entry.upstream_host, entry.key_name, entry.route, model, profileId])
      : dimension === "model"
        ? JSON.stringify(["model", model])
        : dimension === "profile"
          ? JSON.stringify(["profile", profileId])
          : dimension === "credential"
            ? JSON.stringify(["credential", entry.key_name])
            : dimension === "endpoint"
              ? JSON.stringify(["endpoint", endpoint])
              : dimension === "statusCode"
                ? JSON.stringify(["statusCode", entry.status])
                : dimension === "outcome"
                  ? JSON.stringify(["outcome", entry.stream_outcome ?? null])
                  : dimension === "errorSummary"
                    ? JSON.stringify(["errorSummary", errorSummary])
                    : dimension === "scene"
                      ? JSON.stringify(["scene", scene])
                      : JSON.stringify(["searchRecovery", recoveryReason]);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        dimension,
        host: dimension === "identity" ? entry.upstream_host : "",
        credential: dimension === "identity" || dimension === "credential" ? entry.key_name : null,
        model: dimension === "identity" || dimension === "model" ? model : null,
        route: dimension === "identity" ? entry.route : null,
        profile_id: dimension === "identity" || dimension === "profile" ? profileId : null,
        profile_name: dimension === "identity" || dimension === "profile" ? entry.profile_name ?? null : null,
        endpoint: dimension === "endpoint" ? endpoint : null,
        status_code: dimension === "statusCode" ? entry.status : null,
        outcome: dimension === "outcome" ? entry.stream_outcome ?? null : null,
        error_summary: dimension === "errorSummary" ? errorSummary : null,
        scene: dimension === "scene" ? scene : null,
        search_recovery: dimension === "searchRecovery" ? recoveryReason : null,
        count: 0, success: 0, durationTotal: 0, firstTokenTotal: 0, firstTokenCount: 0,
        postFirstTokenTotal: 0, postFirstTokenCount: 0, generationTotal: 0, generationCount: 0, recent: []
      };
      groups.set(key, group);
    }
    const success = logStatusKind(entry) === "normal";
    group.count++;
    group.success += Number(success);
    group.durationTotal += Number.isFinite(entry.duration_ms) ? entry.duration_ms : 0;
    if (typeof entry.first_token_ms === "number" && Number.isFinite(entry.first_token_ms) && entry.first_token_ms >= 0) {
      group.firstTokenTotal += entry.first_token_ms;
      group.firstTokenCount++;
    }
    const postFirstToken = logPostFirstTokenMs(entry);
    if (postFirstToken !== null) {
      group.postFirstTokenTotal += postFirstToken;
      group.postFirstTokenCount++;
    }
    // Same validity rules as the analytics SQL: only stored samples that pass
    // readGenerationSample / generationTokensPerSecond contribute.
    const generationTps = generationTokensPerSecond(entry.generation_sample);
    if (generationTps !== null) {
      group.generationTotal += generationTps;
      group.generationCount++;
    }
    // The log feed is newest-first. Retain only its first ten per group.
    if (group.recent.length < 10) {
      group.recent.push({
        request_id: entry.request_id,
        success,
        time: entry.time,
        status: entry.status,
        duration_ms: entry.duration_ms
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function sampleGroupLatency(group: LogSampleGroup, order: string): number | null {
  if (order === "duration") return group.durationTotal / group.count;
  if (order === "firstToken") return group.firstTokenCount > 0 ? group.firstTokenTotal / group.firstTokenCount : null;
  if (order === "postFirstToken") return group.postFirstTokenCount > 0 ? group.postFirstTokenTotal / group.postFirstTokenCount : null;
  if (order === "generation") return group.generationCount > 0 ? group.generationTotal / group.generationCount : null;
  return null;
}

export const LOG_SAMPLE_CSV_HEADER = [
  "upstream_host",
  "credential",
  "route",
  "profile_id",
  "profile_name",
  "model",
  "calls",
  "failures",
  "success_rate_pct",
  "avg_duration_ms",
  "avg_first_token_ms",
  "avg_post_first_token_ms",
  "avg_generation_tps",
  "recent_pattern"
] as const;

const SAMPLE_METRIC_HEADERS = [
  "calls",
  "failures",
  "success_rate_pct",
  "avg_duration_ms",
  "avg_first_token_ms",
  "avg_post_first_token_ms",
  "avg_generation_tps",
  "recent_pattern"
] as const;

function sampleMetricCells(group: LogSampleGroup): Array<string | number> {
  const failures = group.count - group.success;
  const recent = [...group.recent].reverse().map((result) => result.success ? "OK" : "ERR").join(" ");
  return [
    group.count,
    failures,
    (group.success / group.count * 100).toFixed(1),
    Math.round(group.durationTotal / group.count),
    group.firstTokenCount > 0 ? Math.round(group.firstTokenTotal / group.firstTokenCount) : "",
    group.postFirstTokenCount > 0 ? Math.round(group.postFirstTokenTotal / group.postFirstTokenCount) : "",
    group.generationCount > 0 ? (group.generationTotal / group.generationCount).toFixed(1) : "",
    recent
  ];
}

/** Serialize the currently visible sample groups in their displayed order. */
export function serializeLogSampleGroupsCsv(groups: LogSampleGroup[]): string {
  const dimension = groups[0]?.dimension ?? "identity";
  if (dimension === "identity") {
    const rows = groups.map((group) => [
      group.host,
      group.credential ?? "",
      group.route ?? "",
      group.profile_id ?? "",
      group.profile_name ?? "",
      group.model ?? "",
      ...sampleMetricCells(group)
    ]);
    return csvDocument(LOG_SAMPLE_CSV_HEADER, rows);
  }
  if (dimension === "profile") {
    const rows = groups.map((group) => [
      group.profile_id ?? "",
      group.profile_name ?? "",
      ...sampleMetricCells(group)
    ]);
    return csvDocument(["profile_id", "profile_name", ...SAMPLE_METRIC_HEADERS], rows);
  }
  const keyHeader = dimension === "model" ? "model"
    : dimension === "credential" ? "credential"
      : dimension === "endpoint" ? "endpoint"
        : dimension === "statusCode" ? "status_code"
          : dimension === "outcome" ? "stream_outcome"
            : dimension === "errorSummary" ? "error_summary"
              : dimension === "scene" ? "claude_scene" : "search_recovery";
  const rows = groups.map((group) => [
    dimension === "model" ? group.model ?? ""
      : dimension === "credential" ? group.credential ?? ""
        : dimension === "endpoint" ? group.endpoint ?? ""
          : dimension === "statusCode" ? group.status_code ?? ""
            : dimension === "outcome" ? group.outcome ?? ""
              : dimension === "errorSummary" ? group.error_summary ?? ""
                : dimension === "scene" ? group.scene ?? "" : group.search_recovery ?? "",
    ...sampleMetricCells(group)
  ]);
  return csvDocument([keyHeader, ...SAMPLE_METRIC_HEADERS], rows);
}

export function logSampleCsvFilename(
  now: Date = new Date(),
  dimension: LogSampleGroupDimension = "identity"
): string {
  const suffix = dimension === "identity" ? "" : `-${dimension}`;
  return `compactgate-log-samples${suffix}-${now.toISOString().replace(/[:.]/g, "-")}.csv`;
}

export function downloadLogSampleGroupsCsv(
  groups: LogSampleGroup[],
  now: Date = new Date()
): void {
  const dimension = groups[0]?.dimension ?? "identity";
  downloadCsv(logSampleCsvFilename(now, dimension), serializeLogSampleGroupsCsv(groups));
}

/** Identity/filter target of one sample group, used to reopen it in the logs page. */
export type LogSampleGroupTarget =
  | { kind: "identity"; host: string; model: string | null; route: RequestLogEntry["route"]; profile_id: string | null }
  | { kind: "model"; model: string }
  | { kind: "profile"; profile_id: string | null }
  | { kind: "credential"; credential: string | null }
  | { kind: "endpoint"; endpoint: string }
  | { kind: "statusCode"; statusCode: number }
  | { kind: "outcome"; outcome: StreamOutcome | null }
  | { kind: "errorSummary"; errorSummary: string }
  | { kind: "scene"; scene: ClaudeScene }
  | { kind: "searchRecovery"; searchRecovery: WebSearchRecoveryReason };

function sampleGroupView(group: LogSampleGroup, profileOptions?: readonly AnalyticsProfileOption[]) {
  if (group.dimension === "model") {
    const label = group.model ?? "未知模型";
    return {
      primary: label,
      secondary: "模型",
      sourcePrimary: "按模型聚合",
      sourceSecondary: "目标模型优先 · 与请求日志共用筛选",
      aria: `在日志中查看 模型 ${label}`,
      searchText: `${label} 模型`,
      target: group.model ? { kind: "model", model: group.model } as LogSampleGroupTarget : null
    };
  }
  if (group.dimension === "profile") {
    const label = profileRowLabel(profileOptions, group.profile_id, group.profile_name);
    return {
      primary: label,
      secondary: "档案",
      sourcePrimary: "按档案聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 档案 ${label}`,
      searchText: `${label} 档案 ${group.profile_id ?? "未记录档案"}`,
      target: { kind: "profile", profile_id: group.profile_id } as LogSampleGroupTarget
    };
  }
  if (group.dimension === "credential") {
    const label = group.credential ?? "未标注凭据";
    return {
      primary: label,
      secondary: "凭据",
      sourcePrimary: "按凭据标签聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 凭据 ${label}`,
      searchText: `${label} 凭据`,
      target: { kind: "credential", credential: group.credential } as LogSampleGroupTarget
    };
  }
  if (group.dimension === "endpoint") {
    const label = group.endpoint ?? "未记录端点";
    return {
      primary: label,
      secondary: "端点",
      sourcePrimary: "按端点聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 端点 ${label}`,
      searchText: `${label} 端点`,
      target: group.endpoint ? { kind: "endpoint", endpoint: group.endpoint } as LogSampleGroupTarget : null
    };
  }
  if (group.dimension === "statusCode") {
    const label = group.status_code !== null ? String(group.status_code) : "未知状态码";
    return {
      primary: label,
      secondary: "状态码",
      sourcePrimary: "按状态码聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 状态码 ${label}`,
      searchText: `${label} 状态码`,
      target: group.status_code !== null ? { kind: "statusCode", statusCode: group.status_code } as LogSampleGroupTarget : null
    };
  }
  if (group.dimension === "outcome") {
    const label = streamOutcomeLabel(group.outcome);
    return {
      primary: label,
      secondary: "结果分类",
      sourcePrimary: "按结果分类聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 结果 ${label}`,
      searchText: `${label} 结果分类 结果`,
      target: { kind: "outcome", outcome: group.outcome } as LogSampleGroupTarget
    };
  }
  if (group.dimension === "errorSummary") {
    const label = group.error_summary ?? "无错误摘要";
    return {
      primary: label,
      secondary: "错误摘要",
      sourcePrimary: "按错误摘要聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 错误摘要 ${label}`,
      searchText: `${label} 错误摘要`,
      target: group.error_summary ? { kind: "errorSummary", errorSummary: group.error_summary } as LogSampleGroupTarget : null
    };
  }
  if (group.dimension === "scene") {
    const label = group.scene ? CLAUDE_SCENE_LABELS[group.scene] : "未记录场景";
    return {
      primary: label,
      secondary: "Claude 场景",
      sourcePrimary: "按 Claude 场景聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 Claude 场景 ${label}`,
      searchText: `${label} Claude 场景`,
      target: group.scene ? { kind: "scene", scene: group.scene } as LogSampleGroupTarget : null
    };
  }
  if (group.dimension === "searchRecovery") {
    const label = group.search_recovery ? webSearchRecoveryReasonLabel(group.search_recovery) : "未记录搜索回退";
    return {
      primary: label,
      secondary: "搜索回退",
      sourcePrimary: "按搜索回退原因聚合",
      sourceSecondary: "与请求日志共用筛选",
      aria: `在日志中查看 搜索回退 ${label}`,
      searchText: `${label} 搜索回退`,
      target: group.search_recovery
        ? { kind: "searchRecovery", searchRecovery: group.search_recovery } as LogSampleGroupTarget
        : null
    };
  }
  const route = group.route ?? "primary";
  const profileLabel = profileRowLabel(profileOptions, group.profile_id, group.profile_name);
  return {
    primary: group.host,
    secondary: group.model ?? "未知模型",
    sourcePrimary: group.credential ?? "未记录凭据",
    sourceSecondary: `${routeLabel(route)} · ${profileLabel}`,
    aria: `在日志中查看 ${group.host}${group.model ? ` ${group.model}` : ""} · ${profileLabel}`,
    searchText: `${group.host} ${group.model ?? "未知模型"} ${group.credential ?? "未记录凭据"} ${routeLabel(route)} ${profileLabel}`,
    target: { kind: "identity", host: group.host, model: group.model, route, profile_id: group.profile_id } as LogSampleGroupTarget
  };
}

export function LogSampleGroups({ logs, stale, onOpenInLogs, onOpenRequest, profileOptions }: {
  logs: RequestLogEntry[];
  stale: boolean;
  onOpenInLogs?: (target: LogSampleGroupTarget) => void;
  onOpenRequest?: (requestId: string) => void;
  profileOptions?: readonly AnalyticsProfileOption[];
}) {
  const headingId = useId();
  const descriptionId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const initialPreferences = useMemo(() => readLogSamplePreferences(), []);
  const [order, setOrder] = useState<LogSampleGroupOrder>(initialPreferences.order);
  const [dimension, setDimension] = useState<LogSampleGroupDimension>(initialPreferences.dimension);
  useEffect(() => {
    writeLogSamplePreferences({ dimension, order });
  }, [dimension, order]);
  const groups = useMemo(() => buildLogSampleGroups(logs, dimension), [logs, dimension]);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visible = groups.filter((group) => {
    const label = sampleGroupView(group, profileOptions).searchText.toLocaleLowerCase();
    return terms.every((term) => label.includes(term));
  }).sort((a, b) => {
    if (order === "failures") return (b.count - b.success) - (a.count - a.success) || b.count - a.count;
    if (order === "calls") return b.count - a.count;
    const left = sampleGroupLatency(a, order);
    const right = sampleGroupLatency(b, order);
    if (left === null && right === null) return b.count - a.count;
    if (left === null) return 1;
    if (right === null) return -1;
    // Latency orders put the slowest group first; generation speed is the
    // inverse metric, so its "slowest" order is ascending tokens per second.
    return (order === "generation" ? left - right : right - left) || b.count - a.count;
  });
  const placeholder = dimension === "identity" ? "上游、模型或凭据标签"
    : dimension === "model" ? "模型"
      : dimension === "profile" ? "档案"
        : dimension === "credential" ? "凭据标签"
          : dimension === "endpoint" ? "端点"
            : dimension === "statusCode" ? "状态码"
              : dimension === "outcome" ? "结果分类"
                : dimension === "errorSummary" ? "错误摘要"
                  : dimension === "scene" ? "Claude 场景" : "搜索回退";
  const notePrefix = dimension === "identity"
    ? "按上游、凭据标签、通道、模型与档案分组；模型优先取目标模型。同名凭据无法区分；"
    : dimension === "model"
      ? "按模型分组（优先目标模型，否则来源模型）；未知模型不提供下钻；"
      : dimension === "profile"
        ? "按路由档案分组（含未记录档案）；"
        : dimension === "credential"
          ? "按上游凭据标签分组（含未标注凭据）；同名凭据无法区分；"
          : dimension === "endpoint"
            ? "按端点分组；"
            : dimension === "statusCode"
              ? "按 HTTP 状态码分组；"
              : dimension === "outcome"
                ? "按结果分类分组；"
                : dimension === "errorSummary"
                  ? "按错误摘要分组（含无错误摘要）；"
                  : dimension === "scene"
                    ? "按 Claude 场景分组（含未记录场景）；"
                    : "按搜索回退触发原因分组（含未记录搜索回退）；";
  const note = `${notePrefix}平均首响应与平均首响应后只统计带有效样本的调用，无样本显示“-”；平均生成速度只统计带有效生成样本的调用，无样本显示“-”；以上不代表上游健康状态。`;
  return <section className="log-sample-groups" aria-labelledby={headingId} aria-describedby={descriptionId}>
    <header className="log-sample-heading">
      <h3 id={headingId}>分组明细</h3>
      <p id={descriptionId}>{stale ? "上次结果" : "当前筛选"} · 已加载 {logs.length} 条 · {groups.length} 个分组 · 非全库</p>
    </header>
    <div className="log-sample-toolbar">
      <label>查找分组<input ref={searchRef} type="search" value={query} placeholder={placeholder} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>排序<select className="input" value={order} onChange={(event) => setOrder(event.target.value as LogSampleGroupOrder)}>
        <option value="calls">调用最多</option>
        <option value="failures">失败最多</option>
        <option value="duration">平均耗时最高</option>
        <option value="firstToken">平均首响应最慢</option>
        <option value="postFirstToken">平均首响应后最慢</option>
        <option value="generation">平均生成速度最低</option>
      </select></label>
      <label>分组方式<select className="input log-sample-dimension" value={dimension} onChange={(event) => setDimension(event.target.value as LogSampleGroupDimension)}>
        <option value="identity">上游 · 凭据 · 通道 · 模型 · 档案</option>
        <option value="model">模型</option>
        <option value="profile">档案</option>
        <option value="credential">凭据</option>
        <option value="endpoint">端点</option>
        <option value="statusCode">状态码</option>
        <option value="outcome">结果分类</option>
        <option value="errorSummary">错误摘要</option>
        <option value="scene">Claude 场景</option>
        <option value="searchRecovery">搜索回退</option>
      </select></label>
      <span role="status">显示 {visible.length} / {groups.length} 组</span>
      <button
        type="button"
        className="btn btn-sm log-sample-export-csv"
        disabled={visible.length === 0}
        title="导出当前查找与排序下的分组明细（不含正文）"
        onClick={() => downloadLogSampleGroupsCsv(visible)}
      >
        导出分组 CSV
      </button>
      {query && <button type="button" className="btn btn-sm" onClick={() => { setQuery(""); searchRef.current?.focus(); }}>清除检索</button>}
    </div>
    {visible.length === 0 && <p className="log-sample-no-results">没有匹配的已加载分组。试试更短的关键词，或清除检索。</p>}
    <div className="log-sample-list" role="region" aria-label="样本分组明细">
      <ul>{visible.map((group) => {
        const recent = [...group.recent].reverse();
        const recentSummary = `最近 ${recent.length} 次，从旧到新：${recent.map((result) => result.success ? "成功" : "失败").join("、")}`;
        const failures = group.count - group.success;
        const view = sampleGroupView(group, profileOptions);
        const target = view.target;
        return <li key={group.key}>
          <div className="log-sample-identity">
            <strong>{view.primary}</strong>
            <span>{view.secondary}</span>
          </div>
          <div className="log-sample-source">
            <span>{view.sourcePrimary}</span>
            <small>{view.sourceSecondary}</small>
          </div>
          <dl className="log-sample-metrics">
            <div><dt>调用</dt><dd>{group.count}</dd></div>
            <div><dt>失败</dt><dd className={failures > 0 ? "is-err" : ""}>{failures}</dd></div>
            <div><dt>成功率</dt><dd>{(group.success / group.count * 100).toFixed(1)}%</dd></div>
            <div><dt>平均耗时</dt><dd>{formatDurationMs(Math.round(group.durationTotal / group.count))}</dd></div>
            <div><dt>平均首响应</dt><dd>{group.firstTokenCount > 0 ? formatDurationMs(Math.round(group.firstTokenTotal / group.firstTokenCount)) : "-"}</dd></div>
            <div><dt>平均首响应后</dt><dd>{group.postFirstTokenCount > 0 ? formatDurationMs(Math.round(group.postFirstTokenTotal / group.postFirstTokenCount)) : "-"}</dd></div>
            <div><dt>平均生成速度</dt><dd>{group.generationCount > 0 ? formatGenerationSpeed(group.generationTotal / group.generationCount) : "-"}</dd></div>
          </dl>
          <div className="log-sample-recent">
            <small>最近 {recent.length} 次 · 旧 → 新</small>
            {onOpenRequest ? (
              <span className="log-recent-pattern is-interactive" role="group" aria-label={recentSummary}>
                {recent.map((result) => {
                  const detail = `${result.success ? "成功" : "失败"} · ${formatShortDateTime(result.time)} · ${result.status} · ${formatDurationMs(result.duration_ms)}`;
                  const label = `打开请求 ${result.request_id}（${detail}）`;
                  return <button
                    key={result.request_id}
                    type="button"
                    className="log-recent-open"
                    aria-label={label}
                    title={label}
                    onClick={() => onOpenRequest(result.request_id)}
                  >
                    <i className={result.success ? "is-ok" : "is-err"} aria-hidden="true" />
                  </button>;
                })}
              </span>
            ) : (
              <span className="log-recent-pattern" role="img" aria-label={recentSummary}>
                {recent.map((result) => <i key={result.request_id} className={result.success ? "is-ok" : "is-err"} aria-hidden="true" />)}
              </span>
            )}
          </div>
          {onOpenInLogs && target && <button
            type="button"
            className="btn btn-sm log-sample-open-logs"
            aria-label={view.aria}
            onClick={() => onOpenInLogs(target)}
          >
            在日志中查看
          </button>}
        </li>;
      })}</ul>
    </div>
    <p className="log-sample-note">{note}</p>
  </section>;
}
