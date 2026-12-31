import { generationTokensPerSecond } from "../../shared/generation-metrics.js";
import { routeProvider } from "../../shared/route-meta.js";
import { matchesWebSearchRecovery } from "../../shared/web-search-recovery.js";
import type {
  ClaudeScene,
  HostLogCount,
  LogSearchRecoveryFilter,
  LogStatusKind,
  LogDrilldownFilter,
  ModelLogCount,
  RequestLogEntry,
  RequestLogPage,
  RequestResultCategory,
  OpenAiCompactionMode,
  RouteKind,
  StatusLogCounts,
  StreamOutcome,
  StudioLogEvent
} from "../../shared/types.js";
import { api } from "../shared/api.js";
import type { SelectOption } from "../shared/CustomSelect.js";
export {
  cacheCreationInputTokens,
  cacheReadInputTokens,
  cachedInputTotalTokens,
  displayInputTokens,
  displayTotalTokens,
  formatCacheHitRate,
  hasAdditiveCachedInput,
  hasAdditiveCachedOutput,
  hasTokenDetails,
  totalInputTokens
} from "./log-token-metrics.js";

export type HostFilterOption = HostLogCount;

export const ALL_HOSTS_FILTER = "__all_hosts__";
export const DEFAULT_LOG_PAGE_LIMIT = 200;

/** Log filter vocabulary shared by the URL state, page query, fetch and export. */
export interface LogFilterCriteria {
  route: "all" | RouteKind;
  status: "all" | LogStatusKind;
  host: string;
  search: string;
  /** Exact effective response model; null selects the unknown-model group. */
  responseModel?: string | null;
  /** Exact upstream credential label; null selects the unlabeled group. */
  keyName?: string | null;
  /** Exact stream outcome; null selects rows without a recorded outcome. */
  outcome?: StreamOutcome | null;
  /** Exact semantic result category; null selects legacy rows without one. */
  resultCategory?: RequestResultCategory | null;
  /** Exact display endpoint (path without its query string). */
  endpoint?: string;
  /** Exact HTTP status code (100–599). */
  statusCode?: number;
  /** Exact trimmed, non-empty error summary. */
  errorSummary?: string;
  /** Minimum request duration in milliseconds (positive integer). */
  minDurationMs?: number;
  /** Exclusive maximum request duration in milliseconds (positive integer). */
  maxDurationMs?: number;
  /** Minimum first-token latency in milliseconds (positive integer). */
  minFirstTokenMs?: number;
  /** Exclusive maximum first-token latency in milliseconds (positive integer). */
  maxFirstTokenMs?: number;
  /** Minimum post-first-token latency (duration minus first token) in milliseconds. */
  minPostFirstTokenMs?: number;
  /** Exclusive maximum post-first-token latency (duration minus first token) in milliseconds. */
  maxPostFirstTokenMs?: number;
  /** Minimum generation rate in output tokens per second (positive integer). */
  minGenerationTps?: number;
  /** Exclusive maximum generation rate in output tokens per second (positive integer). */
  maxGenerationTps?: number;
  /** Search fallback filter: any record, a fallback outcome, or a trigger reason. */
  searchRecovery?: LogSearchRecoveryFilter;
  /** Exact Claude scene recorded for Claude requests. */
  scene?: ClaudeScene;
  /** Exact routing profile id; null selects rows without a recorded profile. */
  profileId?: string | null;
  drilldown?: LogDrilldownFilter;
}

export function reasoningEffortLabel(entry: RequestLogEntry): string {
  return entry.reasoning_effort ?? "-";
}

export function responseModelDisplay(entry: RequestLogEntry): string {
  if (entry.effective_response_model) {
    return entry.effective_response_model;
  }

  if (entry.response_model) {
    return entry.response_model;
  }

  if (entry.response_model_source === "target_fallback" && entry.target_model) {
    return entry.target_model;
  }

  return "-";
}

export function responseModelSourceLabel(entry: RequestLogEntry): string {
  if (entry.response_model_source === "upstream" || entry.response_model) {
    return "上游声明";
  }

  if (entry.response_model_source === "target_fallback") {
    return "目标模型推断";
  }

  return "未获得";
}

/** Compare declarations only; a target fallback is not evidence of agreement. */
export function hasResponseModelMismatch(entry: RequestLogEntry): boolean {
  const declared = entry.response_model?.trim();
  const target = entry.target_model?.trim();
  return Boolean(declared && target && declared !== target);
}

export function averageOutputTokensPerSecond(entry: RequestLogEntry): number | null {
  return entry.output_tokens === null || !Number.isFinite(entry.output_tokens) || entry.output_tokens < 0 ||
    !Number.isFinite(entry.duration_ms) || entry.duration_ms <= 0
    ? null : entry.output_tokens * 1000 / entry.duration_ms;
}

export function compactionModeLabel(mode: OpenAiCompactionMode | null | undefined): string {
  switch (mode) {
    case "remote_v1":
      return "Remote V1";
    case "remote_v2":
      return "Remote V2";
    case "local":
      return "Local";
    default:
      return "普通请求";
  }
}

export function compactionModeClass(mode: OpenAiCompactionMode | null | undefined): string {
  return mode ? mode.replace("_", "-") : "none";
}

export function compactionDetectionLabel(entry: RequestLogEntry): string {
  switch (entry.compaction_detection_source) {
    case "path":
      return "专用路径";
    case "input":
      return "compaction_trigger";
    case "body_metadata":
      return "正文 metadata";
    case "header_metadata":
      return "请求头 metadata";
    default:
      return "未记录";
  }
}

export function codexClientDisplay(entry: RequestLogEntry): string {
  const client = entry.codex_client;
  if (!client) {
    return "未识别";
  }

  return `${client.name} ${client.raw_version}${client.is_fork ? " · 二开" : ""}`;
}

export function logStatusKind(entry: RequestLogEntry): LogStatusKind {
  const hasOutcomeError = Boolean(entry.stream_outcome && entry.stream_outcome !== "success");
  const hasErrorSignal =
    entry.status < 200 ||
    entry.status >= 300 ||
    Boolean(entry.error_summary) ||
    entry.stream_terminal_event === "response.failed" ||
    entry.stream_terminal_event === "response.incomplete" ||
    hasOutcomeError;
  return hasErrorSignal ? "error" : "normal";
}

export function logStatusToneClass(entry: RequestLogEntry): "is-ok" | "is-err" {
  return logStatusKind(entry) === "error" ? "is-err" : "is-ok";
}

export function logErrorDetail(entry: RequestLogEntry): string {
  return entry.error_summary ?? [`HTTP ${entry.status}`, entry.stream_outcome, entry.stream_terminal_event].filter(Boolean).join(" · ");
}

export function buildHostFilterOptions(
  hostCounts: HostLogCount[],
  selectedHost: string
): HostFilterOption[] {
  const options = hostCounts.map((option) => ({ ...option }));

  if (selectedHost !== ALL_HOSTS_FILTER && !options.some((option) => option.host === selectedHost)) {
    options.push({
      host: selectedHost,
      total: 0,
      primary: 0,
      compact: 0,
      claude: 0
    });
  }

  return options.sort(compareHostCounts);
}

/** Route filter choices shared by the logs toolbar and the samples quick filters. */
export function logRouteFilterOptions(counts: Record<"all" | RouteKind, number>): SelectOption[] {
  return [
    { value: "all", label: "全部通道", count: counts.all },
    { value: "primary", label: "Codex 主路由", count: counts.primary, meta: "primary", tone: "codex" },
    { value: "compact", label: "Compact 压缩", count: counts.compact, meta: "compact", tone: "compact" },
    { value: "claude", label: "Claude 路由", count: counts.claude, meta: "claude", tone: "claude" }
  ];
}

/** Status filter choices shared by the logs toolbar and the samples quick filters. */
export function logStatusFilterOptions(counts: StatusLogCounts): SelectOption[] {
  return [
    { value: "all", label: "全部", count: counts.all },
    { value: "normal", label: "正常", count: counts.normal, tone: "ok" },
    { value: "error", label: "错误", count: counts.error, tone: "err" }
  ];
}

export function emptyLogPage(limit: number): RequestLogPage {
  return {
    logs: [],
    limit,
    offset: 0,
    total: 0,
    all_total: 0,
    has_more: false,
    counts: {
      all: 0,
      primary: 0,
      compact: 0,
      claude: 0
    },
    provider_counts: {
      all: 0,
      openai: 0,
      claude: 0
    },
    status_counts: {
      all: 0,
      normal: 0,
      error: 0
    },
    host_counts: [],
    model_counts: []
  };
}

export async function fetchLogPage({
  route,
  status,
  host,
  search,
  responseModel,
  keyName,
  outcome,
  resultCategory,
  endpoint,
  statusCode,
  errorSummary,
  minDurationMs,
  maxDurationMs,
  minFirstTokenMs,
  maxFirstTokenMs,
  minPostFirstTokenMs,
  maxPostFirstTokenMs,
  minGenerationTps,
  maxGenerationTps,
  searchRecovery,
  scene,
  profileId,
  drilldown,
  limit,
  offset,
  beforeSequence
}: LogFilterCriteria & {
  limit: number;
  offset: number;
  beforeSequence?: number;
}, signal?: AbortSignal): Promise<RequestLogPage> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (beforeSequence === undefined) params.set("offset", String(offset));
  else params.set("before_sequence", String(beforeSequence));

  if (route !== "all") {
    params.set("route", route);
  }

  if (status !== "all") {
    params.set("status", status);
  }

  if (host !== ALL_HOSTS_FILTER) {
    params.set("host", host);
  }

  if (responseModel !== undefined) {
    params.set("response_model", responseModel ?? "");
  }

  if (keyName !== undefined) {
    params.set("key_name", keyName ?? "");
  }

  if (outcome !== undefined) {
    params.set("outcome", outcome ?? "");
  }

  if (resultCategory !== undefined) {
    params.set("result_category", resultCategory ?? "");
  }

  if (endpoint !== undefined) {
    params.set("endpoint", endpoint);
  }

  if (statusCode !== undefined) {
    params.set("status_code", String(statusCode));
  }

  if (errorSummary !== undefined) {
    params.set("error_summary", errorSummary);
  }

  if (minDurationMs !== undefined) {
    params.set("min_duration_ms", String(minDurationMs));
  }

  if (maxDurationMs !== undefined) {
    params.set("max_duration_ms", String(maxDurationMs));
  }

  if (minFirstTokenMs !== undefined) {
    params.set("min_first_token_ms", String(minFirstTokenMs));
  }

  if (maxFirstTokenMs !== undefined) {
    params.set("max_first_token_ms", String(maxFirstTokenMs));
  }

  if (minPostFirstTokenMs !== undefined) {
    params.set("min_post_first_token_ms", String(minPostFirstTokenMs));
  }

  if (maxPostFirstTokenMs !== undefined) {
    params.set("max_post_first_token_ms", String(maxPostFirstTokenMs));
  }

  if (minGenerationTps !== undefined) {
    params.set("min_generation_tps", String(minGenerationTps));
  }

  if (maxGenerationTps !== undefined) {
    params.set("max_generation_tps", String(maxGenerationTps));
  }

  if (searchRecovery !== undefined) {
    params.set("search_recovery", searchRecovery);
  }

  if (scene !== undefined) {
    params.set("scene", scene);
  }

  if (profileId !== undefined) {
    params.set("profile_id", profileId ?? "");
  }

  const keyword = search.trim();
  if (drilldown) {
    params.set("from", drilldown.from);
    params.set("to", drilldown.to);
    if (drilldown.calendar_tz) params.set("calendar_tz", drilldown.calendar_tz);
    if (drilldown.model !== undefined) params.set("model", drilldown.model ?? "");
  }
  if (keyword.length > 0) {
    params.set("search", keyword);
  }

  return api<RequestLogPage>(`/api/logs/recent?${params.toString()}`, { signal });
}

export function appendLogPage(previous: RequestLogPage, nextPage: RequestLogPage): RequestLogPage {
  const logs = mergeUniqueLogs([...previous.logs, ...nextPage.logs]).slice(0, nextPage.total);
  return {
    ...nextPage,
    offset: 0,
    logs,
    ...(nextPage.next_before_sequence === null ? { next_before_sequence: previous.next_before_sequence ?? null } : {}),
    has_more: nextPage.next_before_sequence === undefined ? logs.length < nextPage.total : nextPage.has_more
  };
}

export function mergeSnapshotLogPage(
  previous: RequestLogPage,
  snapshotPage: RequestLogPage
): RequestLogPage {
  const previousOwnsTail = previous.next_before_sequence != null && snapshotPage.next_before_sequence != null &&
    previous.next_before_sequence < snapshotPage.next_before_sequence;
  // Disjoint head/tail windows can hide a middle page. Restart at the head rather than skipping it.
  const previousHead = previous.logs[0]?.sequence;
  if (previousOwnsTail && previousHead !== undefined && snapshotPage.next_before_sequence! > previousHead + 1) {
    return snapshotPage;
  }
  const logs = mergeUniqueLogs([...snapshotPage.logs, ...previous.logs]);
  return {
    ...snapshotPage,
    offset: 0,
    logs,
    has_more: snapshotPage.next_before_sequence === undefined ? logs.length < snapshotPage.total :
      previousOwnsTail ? previous.has_more : snapshotPage.has_more,
    ...(previousOwnsTail ? { next_before_sequence: previous.next_before_sequence } : {})
  };
}

export function mergeLiveLogPage(
  previous: RequestLogPage,
  nextEntry: RequestLogEntry,
  routeFilter: "all" | RouteKind,
  statusFilter: "all" | LogStatusKind,
  hostFilter: string,
  searchFilter: string,
  operation: "insert" | "update" = "insert",
  drilldown?: LogDrilldownFilter,
  responseModelFilter?: string | null,
  keyNameFilter?: string | null,
  minDurationMs?: number,
  maxDurationMs?: number,
  outcomeFilter?: StreamOutcome | null,
  endpointFilter?: string,
  statusCodeFilter?: number,
  errorSummaryFilter?: string,
  minFirstTokenMs?: number,
  maxFirstTokenMs?: number,
  minPostFirstTokenMs?: number,
  maxPostFirstTokenMs?: number,
  minGenerationTps?: number,
  maxGenerationTps?: number,
  searchRecoveryFilter?: LogSearchRecoveryFilter,
  sceneFilter?: ClaudeScene,
  profileIdFilter?: string | null,
  resultCategoryFilter?: RequestResultCategory | null
): RequestLogPage {
  if (operation === "update") {
    const existingIndex = previous.logs.findIndex(
      (entry) => entry.request_id === nextEntry.request_id
    );
    if (existingIndex < 0) {
      return previous;
    }

    const nextLogs = [...previous.logs];
    nextLogs[existingIndex] = nextEntry;
    return {
      ...previous,
      logs: nextLogs
    };
  }

  const duplicate = (nextEntry.sequence !== undefined && previous.latest_sequence !== undefined &&
    nextEntry.sequence <= previous.latest_sequence) ||
    previous.logs.some((entry) => entry.request_id === nextEntry.request_id);
  const matchesFilter = logEntryMatchesFilter(nextEntry, routeFilter, statusFilter, hostFilter, searchFilter, drilldown, responseModelFilter, keyNameFilter, minDurationMs, maxDurationMs, outcomeFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, resultCategoryFilter);
  const matchesRouteCountScope = logEntryMatchesFilter(nextEntry, "all", statusFilter, hostFilter, searchFilter, drilldown, responseModelFilter, keyNameFilter, minDurationMs, maxDurationMs, outcomeFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, resultCategoryFilter);
  const matchesStatusCountScope = logEntryMatchesFilter(nextEntry, routeFilter, "all", hostFilter, searchFilter, drilldown, responseModelFilter, keyNameFilter, minDurationMs, maxDurationMs, outcomeFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, resultCategoryFilter);
  const matchesHostCountScope = logEntryMatchesFilter(nextEntry, routeFilter, statusFilter, ALL_HOSTS_FILTER, searchFilter, drilldown, responseModelFilter, keyNameFilter, minDurationMs, maxDurationMs, outcomeFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, resultCategoryFilter);
  // The model facet counts every model in the current route/status/host scope,
  // so the entry's own model filter and drilldown model are left out here.
  const matchesModelCountScope = logEntryMatchesFilter(nextEntry, routeFilter, statusFilter, hostFilter, searchFilter, drilldown ? { ...drilldown, model: undefined } : undefined, undefined, keyNameFilter, minDurationMs, maxDurationMs, outcomeFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, resultCategoryFilter);
  const loadedWindowSize = Math.max(previous.limit, previous.logs.length);
  const matchingLogs = matchesFilter
    ? mergeUniqueLogs([nextEntry, ...previous.logs.filter((entry) => entry.request_id !== nextEntry.request_id)])
    : previous.logs;
  const cropped = matchingLogs.length > loadedWindowSize;
  const nextLogs = cropped ? matchingLogs.slice(0, loadedWindowSize) : matchingLogs;
  const nextTotal = previous.total + (matchesFilter && !duplicate ? 1 : 0);
  const nextRouteCounts = bump(
    previous.counts,
    nextEntry.route,
    duplicate || !matchesRouteCountScope
  );

  return {
    ...previous,
    latest_sequence: nextEntry.sequence === undefined ? previous.latest_sequence
      : Math.max(previous.latest_sequence ?? 0, nextEntry.sequence),
    logs: nextLogs,
    total: nextTotal,
    all_total: previous.all_total + (duplicate ? 0 : 1),
    has_more: previous.next_before_sequence === undefined ? nextLogs.length < nextTotal : previous.has_more || cropped,
    ...(previous.next_before_sequence !== undefined && (cropped || previous.next_before_sequence === null)
      ? { next_before_sequence: nextLogs.at(-1)?.sequence ?? null } : {}),
    counts: nextRouteCounts,
    provider_counts: bump(
      previous.provider_counts,
      routeProvider(nextEntry.route),
      duplicate || !matchesRouteCountScope
    ),
    status_counts: bump(
      previous.status_counts,
      logStatusKind(nextEntry),
      duplicate || !matchesStatusCountScope
    ),
    host_counts: incrementHostCounts(previous.host_counts, nextEntry, duplicate || !matchesHostCountScope),
    model_counts: incrementModelCounts(previous.model_counts ?? [], nextEntry, duplicate || !matchesModelCountScope)
  };
}

export function replayLiveLogEvents(
  page: RequestLogPage,
  events: StudioLogEvent[],
  routeFilter: "all" | RouteKind,
  statusFilter: "all" | LogStatusKind,
  hostFilter: string,
  searchFilter: string,
  drilldown?: LogDrilldownFilter,
  responseModelFilter?: string | null,
  keyNameFilter?: string | null,
  minDurationMs?: number,
  maxDurationMs?: number,
  outcomeFilter?: StreamOutcome | null,
  endpointFilter?: string,
  statusCodeFilter?: number,
  errorSummaryFilter?: string,
  minFirstTokenMs?: number,
  maxFirstTokenMs?: number,
  minPostFirstTokenMs?: number,
  maxPostFirstTokenMs?: number,
  minGenerationTps?: number,
  maxGenerationTps?: number,
  searchRecoveryFilter?: LogSearchRecoveryFilter,
  sceneFilter?: ClaudeScene,
  profileIdFilter?: string | null,
  resultCategoryFilter?: RequestResultCategory | null
): RequestLogPage {
  return events.reduce(
    (current, event) => mergeLiveLogPage(
      current,
      event.entry,
      routeFilter,
      statusFilter,
      hostFilter,
      searchFilter,
      event.operation ?? "insert",
      drilldown,
      responseModelFilter,
      keyNameFilter,
      minDurationMs,
      maxDurationMs,
      outcomeFilter,
      endpointFilter,
      statusCodeFilter,
      errorSummaryFilter,
      minFirstTokenMs,
      maxFirstTokenMs,
      minPostFirstTokenMs,
      maxPostFirstTokenMs,
      minGenerationTps,
      maxGenerationTps,
      searchRecoveryFilter,
      sceneFilter,
      profileIdFilter,
      resultCategoryFilter
    ),
    page
  );
}

function mergeUniqueLogs(logs: RequestLogEntry[]): RequestLogEntry[] {
  const seen = new Set<string>();
  const next: RequestLogEntry[] = [];

  for (const entry of logs) {
    if (seen.has(entry.request_id)) {
      continue;
    }

    seen.add(entry.request_id);
    next.push(entry);
  }

  return next.sort((left, right) => left.sequence !== undefined && right.sequence !== undefined
    ? right.sequence - left.sequence : 0);
}

/** Post-first-token latency (duration minus first token); null unless both samples are valid. */
export function logPostFirstTokenMs(entry: Pick<RequestLogEntry, "duration_ms" | "first_token_ms">): number | null {
  return entry.first_token_ms !== null && entry.duration_ms >= 0 && entry.first_token_ms >= 0 &&
    entry.duration_ms >= entry.first_token_ms
    ? entry.duration_ms - entry.first_token_ms
    : null;
}

function logEntryMatchesFilter(
  entry: RequestLogEntry,
  routeFilter: "all" | RouteKind,
  statusFilter: "all" | LogStatusKind,
  hostFilter: string,
  searchFilter: string,
  drilldown?: LogDrilldownFilter,
  responseModelFilter?: string | null,
  keyNameFilter?: string | null,
  minDurationMs?: number,
  maxDurationMs?: number,
  outcomeFilter?: StreamOutcome | null,
  endpointFilter?: string,
  statusCodeFilter?: number,
  errorSummaryFilter?: string,
  minFirstTokenMs?: number,
  maxFirstTokenMs?: number,
  minPostFirstTokenMs?: number,
  maxPostFirstTokenMs?: number,
  minGenerationTps?: number,
  maxGenerationTps?: number,
  searchRecoveryFilter?: LogSearchRecoveryFilter,
  sceneFilter?: ClaudeScene,
  profileIdFilter?: string | null,
  resultCategoryFilter?: RequestResultCategory | null
): boolean {
  const routeMatches = routeFilter === "all" || entry.route === routeFilter;
  const statusMatches = statusFilter === "all" || logStatusKind(entry) === statusFilter;
  const hostMatches = hostFilter === ALL_HOSTS_FILTER || entry.upstream_host === hostFilter;
  const searchMatches = logEntryMatchesSearch(entry, searchFilter);
  const model = entry.response_model_source === "target_fallback" ? entry.target_model : entry.response_model;
  const responseModelMatches = responseModelFilter === undefined || model === responseModelFilter;
  const keyNameMatches = keyNameFilter === undefined || entry.key_name === keyNameFilter;
  const durationMatches = (minDurationMs === undefined || entry.duration_ms >= minDurationMs) &&
    (maxDurationMs === undefined || entry.duration_ms < maxDurationMs);
  const firstTokenMatches = (minFirstTokenMs === undefined || (entry.first_token_ms !== null && entry.first_token_ms >= minFirstTokenMs)) &&
    (maxFirstTokenMs === undefined || (entry.first_token_ms !== null && entry.first_token_ms < maxFirstTokenMs));
  // Mirrors LOG_POST_FIRST_TOKEN_MS_SQL: both samples valid and non-negative,
  // with the first token arriving no later than the request finished.
  const postFirstTokenMs = logPostFirstTokenMs(entry);
  const postFirstTokenMatches = (minPostFirstTokenMs === undefined || (postFirstTokenMs !== null && postFirstTokenMs >= minPostFirstTokenMs)) &&
    (maxPostFirstTokenMs === undefined || (postFirstTokenMs !== null && postFirstTokenMs < maxPostFirstTokenMs));
  // Mirrors LOG_GENERATION_TPS_SQL: the stored-sample validity rules match the
  // per-log generation rate, so live rows and SQL filters agree.
  const generationTps = generationTokensPerSecond(entry.generation_sample);
  const generationMatches = (minGenerationTps === undefined || (generationTps !== null && generationTps >= minGenerationTps)) &&
    (maxGenerationTps === undefined || (generationTps !== null && generationTps < maxGenerationTps));
  const outcomeMatches = outcomeFilter === undefined || (entry.stream_outcome ?? null) === outcomeFilter;
  const resultCategoryMatches = resultCategoryFilter === undefined || (entry.result_category ?? null) === resultCategoryFilter;
  const endpointMatches = endpointFilter === undefined || entry.endpoint === endpointFilter;
  const statusCodeMatches = statusCodeFilter === undefined || entry.status === statusCodeFilter;
  const errorSummaryMatches = errorSummaryFilter === undefined || (entry.error_summary ?? "").trim() === errorSummaryFilter;
  // Mirrors LOG_WEB_SEARCH_RECOVERY_* SQL: only fully valid recovery records match.
  const searchRecoveryMatches = searchRecoveryFilter === undefined || matchesWebSearchRecovery(entry.web_search_recovery, searchRecoveryFilter);
  const sceneMatches = sceneFilter === undefined || entry.claude_scene === sceneFilter;
  const profileIdMatches = profileIdFilter === undefined || (entry.profile_id ?? null) === profileIdFilter;
  const drilldownMatches = !drilldown || (
    entry.time >= drilldown.from && entry.time < drilldown.to &&
    (drilldown.model === undefined || model === drilldown.model)
  );
  return routeMatches && statusMatches && hostMatches && searchMatches && responseModelMatches && keyNameMatches && durationMatches && firstTokenMatches && postFirstTokenMatches && generationMatches && outcomeMatches && resultCategoryMatches && endpointMatches && statusCodeMatches && errorSummaryMatches && searchRecoveryMatches && sceneMatches && profileIdMatches && drilldownMatches;
}

function logEntryMatchesSearch(entry: RequestLogEntry, searchFilter: string): boolean {
  const keyword = foldSearchCase(searchFilter.trim());
  if (keyword.length === 0) {
    return true;
  }

  return [
    entry.request_id,
    entry.route,
    entry.method,
    entry.path,
    entry.endpoint,
    entry.request_type,
    entry.reasoning_effort,
    entry.source_model,
    entry.target_model,
    entry.response_model,
    entry.compaction_mode,
    entry.stream_outcome,
    entry.result_category,
    entry.claude_scene,
    entry.request_summary,
    entry.upstream_host,
    entry.key_name,
    entry.profile_id,
    entry.profile_name,
    entry.error_summary,
    String(entry.status)
  ].some((value) => value !== null && value !== undefined && foldSearchCase(value).includes(keyword));
}

// Match SQLite LIKE: ASCII case-insensitive, non-ASCII characters literal.
function foldSearchCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function bump<K extends string>(
  counts: Record<"all" | K, number>,
  key: K,
  skip: boolean
): Record<"all" | K, number> {
  if (skip) {
    return counts;
  }

  return {
    ...counts,
    all: counts.all + 1,
    [key]: counts[key] + 1
  };
}

function incrementHostCounts(
  hostCounts: HostLogCount[],
  entry: RequestLogEntry,
  duplicate: boolean
): HostLogCount[] {
  if (duplicate) {
    return hostCounts;
  }

  const next = hostCounts.map((option) => ({ ...option }));
  const existing = next.find((option) => option.host === entry.upstream_host);

  if (existing) {
    existing.total += 1;
    existing[entry.route] += 1;
  } else {
    next.push({
      host: entry.upstream_host,
      total: 1,
      primary: entry.route === "primary" ? 1 : 0,
      compact: entry.route === "compact" ? 1 : 0,
      claude: entry.route === "claude" ? 1 : 0
    });
  }

  return next.sort(compareHostCounts);
}

function compareHostCounts(left: HostLogCount, right: HostLogCount): number {
  if (right.total !== left.total) {
    return right.total - left.total;
  }

  return left.host.localeCompare(right.host);
}

function incrementModelCounts(
  modelCounts: ModelLogCount[],
  entry: RequestLogEntry,
  duplicate: boolean
): ModelLogCount[] {
  if (duplicate) {
    return modelCounts;
  }

  const model = entry.response_model_source === "target_fallback" ? entry.target_model : entry.response_model;
  const next = modelCounts.map((option) => ({ ...option }));
  const existing = next.find((option) => option.model === model);

  if (existing) {
    existing.total += 1;
  } else {
    next.push({ model, total: 1 });
  }

  return next.sort(compareModelCounts);
}

function compareModelCounts(left: ModelLogCount, right: ModelLogCount): number {
  if (right.total !== left.total) {
    return right.total - left.total;
  }

  if (left.model === null || right.model === null) {
    return left.model === right.model ? 0 : left.model === null ? 1 : -1;
  }

  return left.model.localeCompare(right.model);
}
