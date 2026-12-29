import { useId, useMemo, useRef, useState } from "react";
import type { RequestLogEntry } from "../../shared/types.js";
import { generationTokensPerSecond } from "../../shared/generation-metrics.js";
import { routeLabel } from "../../shared/route-meta.js";
import { formatGenerationSpeed } from "../analytics/analytics-data.js";
import { profileRowLabel, type AnalyticsProfileOption } from "../analytics/AnalyticsShared.js";
import { formatDurationMs } from "../shared/format.js";
import { csvDocument, downloadCsv } from "../shared/csv.js";
import { logPostFirstTokenMs, logStatusKind } from "./log-utils.js";

export function buildLogSampleGroups(logs: RequestLogEntry[]) {
  const groups = new Map<string, { key: string; host: string; credential: string | null;
    model: string | null; route: RequestLogEntry["route"]; profile_id: string | null; profile_name: string | null;
    count: number; success: number; durationTotal: number;
    firstTokenTotal: number; firstTokenCount: number; postFirstTokenTotal: number; postFirstTokenCount: number;
    generationTotal: number; generationCount: number; recent: boolean[] }>();
  for (const entry of logs) {
    const model = entry.target_model ?? entry.source_model;
    const profileId = entry.profile_id ?? null;
    const key = JSON.stringify([entry.upstream_host, entry.key_name, entry.route, model, profileId]);
    let group = groups.get(key);
    if (!group) {
      group = {
        key, host: entry.upstream_host, credential: entry.key_name, model, route: entry.route,
        profile_id: profileId, profile_name: entry.profile_name ?? null,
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
    if (group.recent.length < 10) group.recent.push(success);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function sampleGroupLatency(group: ReturnType<typeof buildLogSampleGroups>[number], order: string): number | null {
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

/** Serialize the currently visible sample groups in their displayed order. */
export function serializeLogSampleGroupsCsv(groups: ReturnType<typeof buildLogSampleGroups>): string {
  const rows = groups.map((group) => {
    const failures = group.count - group.success;
    const recent = [...group.recent].reverse().map((ok) => ok ? "OK" : "ERR").join(" ");
    return [
      group.host,
      group.credential ?? "",
      group.route,
      group.profile_id ?? "",
      group.profile_name ?? "",
      group.model ?? "",
      group.count,
      failures,
      (group.success / group.count * 100).toFixed(1),
      Math.round(group.durationTotal / group.count),
      group.firstTokenCount > 0 ? Math.round(group.firstTokenTotal / group.firstTokenCount) : "",
      group.postFirstTokenCount > 0 ? Math.round(group.postFirstTokenTotal / group.postFirstTokenCount) : "",
      group.generationCount > 0 ? (group.generationTotal / group.generationCount).toFixed(1) : "",
      recent
    ];
  });
  return csvDocument(LOG_SAMPLE_CSV_HEADER, rows);
}

export function logSampleCsvFilename(now: Date = new Date()): string {
  return `compactgate-log-samples-${now.toISOString().replace(/[:.]/g, "-")}.csv`;
}

export function downloadLogSampleGroupsCsv(
  groups: ReturnType<typeof buildLogSampleGroups>,
  now: Date = new Date()
): void {
  downloadCsv(logSampleCsvFilename(now), serializeLogSampleGroupsCsv(groups));
}

/** The host/route/model/profile identity of one sample group, used to reopen it in the logs page. */
export interface LogSampleGroupTarget {
  host: string;
  model: string | null;
  route: RequestLogEntry["route"];
  profile_id: string | null;
}

export function LogSampleGroups({ logs, stale, onOpenInLogs, profileOptions }: {
  logs: RequestLogEntry[];
  stale: boolean;
  onOpenInLogs?: (target: LogSampleGroupTarget) => void;
  profileOptions?: readonly AnalyticsProfileOption[];
}) {
  const headingId = useId();
  const descriptionId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const groups = useMemo(() => buildLogSampleGroups(logs), [logs]);
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState("calls");
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visible = groups.filter((group) => {
    const label = `${group.host} ${group.model ?? "未知模型"} ${group.credential ?? "未记录凭据"} ${routeLabel(group.route)} ${profileRowLabel(profileOptions, group.profile_id, group.profile_name)}`.toLocaleLowerCase();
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
  return <section className="log-sample-groups" aria-labelledby={headingId} aria-describedby={descriptionId}>
    <header className="log-sample-heading">
      <h3 id={headingId}>分组明细</h3>
      <p id={descriptionId}>{stale ? "上次结果" : "当前筛选"} · 已加载 {logs.length} 条 · {groups.length} 个分组 · 非全库</p>
    </header>
    <div className="log-sample-toolbar">
      <label>查找分组<input ref={searchRef} type="search" value={query} placeholder="上游、模型或凭据标签" onChange={(event) => setQuery(event.target.value)} /></label>
      <label>排序<select className="input" value={order} onChange={(event) => setOrder(event.target.value)}>
        <option value="calls">调用最多</option>
        <option value="failures">失败最多</option>
        <option value="duration">平均耗时最高</option>
        <option value="firstToken">平均首响应最慢</option>
        <option value="postFirstToken">平均首响应后最慢</option>
        <option value="generation">平均生成速度最低</option>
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
        const failures = group.count - group.success;
        return <li key={group.key}>
          <div className="log-sample-identity">
            <strong>{group.host}</strong>
            <span>{group.model ?? "未知模型"}</span>
          </div>
          <div className="log-sample-source">
            <span>{group.credential ?? "未记录凭据"}</span>
            <small>{routeLabel(group.route)} · {profileRowLabel(profileOptions, group.profile_id, group.profile_name)}</small>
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
            <span className="log-recent-pattern" role="img" aria-label={`最近 ${recent.length} 次，从旧到新：${recent.map((ok) => ok ? "成功" : "失败").join("、")}`}>
              {recent.map((ok, index) => <i key={index} className={ok ? "is-ok" : "is-err"} aria-hidden="true" />)}
            </span>
          </div>
          {onOpenInLogs && <button
            type="button"
            className="btn btn-sm log-sample-open-logs"
            aria-label={`在日志中查看 ${group.host}${group.model ? ` ${group.model}` : ""} · ${profileRowLabel(profileOptions, group.profile_id, group.profile_name)}`}
            onClick={() => onOpenInLogs({ host: group.host, model: group.model, route: group.route, profile_id: group.profile_id })}
          >
            在日志中查看
          </button>}
        </li>;
      })}</ul>
    </div>
    <p className="log-sample-note">按上游、凭据标签、通道、模型与档案分组；模型优先取目标模型。平均首响应与平均首响应后只统计带有效样本的调用，无样本显示“-”；平均生成速度只统计带有效生成样本的调用，无样本显示“-”；同名凭据无法区分，以上不代表上游健康状态。</p>
  </section>;
}
