import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { HTMLMotionProps } from "framer-motion";
import { CLAUDE_SCENES, CLAUDE_SCENE_LABELS, isClaudeScene } from "../../shared/claude-scheduling.js";
import { PROVIDER_LABELS, routeLabel } from "../../shared/route-meta.js";
import { STREAM_OUTCOMES, streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { REQUEST_RESULT_CATEGORIES, requestResultCategoryLabel } from "../../shared/result-category.js";
import { LOG_SEARCH_RECOVERY_FILTERS, logSearchRecoveryFilterLabel } from "../../shared/web-search-recovery.js";
import type {
  ClaudeScene,
  LogSearchRecoveryFilter,
  LogStatusKind,
  LogDrilldownFilter,
  ModelLogCount,
  ProviderLogCounts,
  RequestLogEntry,
  RequestResultCategory,
  RouteKind,
  StatusLogCounts,
  StreamOutcome
} from "../../shared/types.js";
import { CustomSelect } from "../shared/CustomSelect.js";
import { modelFilterSelectOptions } from "../shared/model-filter-options.js";
import { DateRangePicker } from "../analytics/DateRangePicker.js";
import { LogDetailPanel } from "./LogDetailRow.js";
import { LogLivePauseButton, LogLivePausedNotice, useLogLivePauseShortcut } from "./LogLivePauseButton.js";
import { LogMobileCard } from "./LogMobileCard.js";
import { LogRowCells } from "./LogRowCells.js";
import {
  ALL_HOSTS_FILTER,
  fetchLogPage,
  type HostFilterOption,
  logRouteFilterOptions,
  logStatusFilterOptions,
  logStatusKind
} from "./log-utils.js";
import { readOpenLogIdFromHash, writeOpenLogIdToHash, logFiltersToQuery, type LogFilterState } from "./log-filter-url.js";
import type { LogSavedView } from "./log-views.js";
import { LogSavedViews } from "./LogSavedViews.js";
import { CopyActionButton } from "../shared/CopyActionButton.js";
import {
  activeLogTimePreset,
  applyLogDateRange,
  applyLogTimePreset,
  LOG_TIME_PRESETS,
  logDrilldownDateInputs,
  logDrilldownRange
} from "./log-time-presets.js";
import { useLogTableScroll } from "./useLogTableScroll.js";
import { useMediaQuery, useNarrowViewport } from "./useNarrowViewport.js";
import { groupLogAnimations, isLogTailTrim, sameLogEntries, ROW_SPRING_TRANSITION } from "./useStaggeredLogs.js";
import { isEditableTarget } from "../shared/studio-commands.js";
import { api, errorSummary } from "../shared/api.js";
import { formatDurationMs } from "../shared/format.js";
import { collectLogPages, downloadLogCsv, downloadLogExport, LOG_EXPORT_ALL_MAX_ROWS, LOG_EXPORT_ALL_PAGE_SIZE, type LogExportFilters } from "./log-export.js";

function logEntryKey(entry: RequestLogEntry): string {
  return `${entry.request_id}-${entry.time}`;
}

function logRowTriggers(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(
    ".log-table-body tr.log-row[data-log-id], .logs-mobile-list .log-mobile-summary"
  ));
}
const MotionDiv = motion.div;
const MotionSpan = motion.span;
const MotionTr = motion.tr;

const detailTransition = {
  duration: 0.2,
  ease: [0.16, 1, 0.3, 1] as const
};

// Preset HTTP status codes offered in the logs filter; a URL value outside the
// list stays selectable through the extra option built at render time.
const STATUS_CODE_FILTER_OPTIONS = [200, 400, 401, 403, 404, 429, 500, 502, 503, 504];

// Module-level so the prop identity is stable across renders — a fresh object
// every tick would defeat memoization of the row components below.
const REDUCED_MOTION_TRANSITION = { duration: 0.01 };

// Keep searchable cells and focusable rows; mount heavy cells near the viewport.
function LogMotionRow({ reduceMotion, entry, showAllColumns, ...props }: HTMLMotionProps<"tr"> & {
  reduceMotion: boolean; entry: RequestLogEntry; showAllColumns: boolean;
}) {
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [focused, setFocused] = useState(false);
  return <MotionTr {...props} layout layoutDependency={visible && !reduceMotion ? undefined : false}
    viewport={{ margin: "600px 0px" }}
    onViewportEnter={() => setVisible(true)} onViewportLeave={() => setVisible(false)}
    onFocusCapture={() => setFocused(true)}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}>
    <LogRowCells entry={entry} showAllColumns={showAllColumns}
      offscreen={!visible && !focused && props["aria-expanded"] !== true} />
  </MotionTr>;
}

function LogMotionCard({ reduceMotion, ...props }: HTMLMotionProps<"div"> & { reduceMotion: boolean }) {
  const [visible, setVisible] = useState(false);
  return <MotionDiv {...props} layout layoutDependency={visible && !reduceMotion ? undefined : false}
    onViewportEnter={() => setVisible(true)} onViewportLeave={() => setVisible(false)} />;
}

type LogGroup = ReturnType<typeof groupLogAnimations>[number];

const LogAnimationGroup = memo(function LogAnimationGroup({ group, render, initial }: {
  group: LogGroup;
  render: (group: LogGroup) => ReactNode;
  initial: boolean;
}) {
  return <AnimatePresence initial={initial} propagate>{render(group)}</AnimatePresence>;
}, (previous, next) => previous.render === next.render &&
  // initial only controls newly mounted groups, not existing rows.
  (sameLogEntries(previous.group.logs, next.group.logs) ||
    JSON.stringify(previous.group.logs) === JSON.stringify(next.group.logs)));

export function LogsPage({
  logs, pendingLogCount = 0,
  livePaused = false, pausedLiveCount = 0, onToggleLivePaused, onApplyLogView,
  logCounts, providerCounts, statusCounts, totalLogCount, allLogCount,
  hostOptions, modelCounts = [], profileOptions, hasMoreLogs, isLoadingLogs, isLoadingMoreLogs, hasStaleLogs,
  routeFilter, statusFilter, hostFilter, searchFilter, responseModelFilter, keyNameFilter, outcomeFilter, resultCategoryFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, drilldown, onDrilldownChange,
  onRouteFilterChange, onStatusFilterChange, onHostFilterChange, onSearchFilterChange, onResponseModelFilterChange, onKeyNameFilterChange, onOutcomeFilterChange, onResultCategoryFilterChange, onEndpointFilterChange, onStatusCodeFilterChange, onErrorSummaryFilterChange, onMinDurationMsChange, onMaxDurationMsChange, onMinFirstTokenMsChange, onMaxFirstTokenMsChange, onMinPostFirstTokenMsChange, onMaxPostFirstTokenMsChange, onMinGenerationTpsChange, onMaxGenerationTpsChange, onSearchRecoveryFilterChange, onSceneFilterChange, onProfileIdFilterChange,
  onLoadMore, onRetryLogs, onOpenSamples, onPreviewRoute, error
}: {
  logs: RequestLogEntry[];
  pendingLogCount?: number;
  livePaused?: boolean;
  pausedLiveCount?: number;
  onToggleLivePaused?: () => void;
  onApplyLogView?: (filters: LogFilterState) => void;
  logCounts: Record<"all" | RouteKind, number>;
  providerCounts: ProviderLogCounts; statusCounts: StatusLogCounts;
  totalLogCount: number; allLogCount: number; hostOptions: HostFilterOption[];
  /** Effective response model counts under the current scope excluding the model filter. */
  modelCounts?: ModelLogCount[];
  /** Configured profiles offered in the 档案 filter; the active filter stays listed even if absent. */
  profileOptions?: Array<{ value: string; label: string; meta?: string }>;
  hasMoreLogs: boolean; isLoadingLogs: boolean; isLoadingMoreLogs: boolean;
  hasStaleLogs: boolean;
  routeFilter: "all" | RouteKind; statusFilter: "all" | LogStatusKind; hostFilter: string; searchFilter: string;
  /** Exact effective response model filter; null means the unknown-model group. */
  responseModelFilter?: string | null;
  /** Exact upstream credential label filter; null means the unlabeled group. */
  keyNameFilter?: string | null;
  /** Exact stream outcome filter; null means rows without a recorded outcome. */
  outcomeFilter?: StreamOutcome | null;
  /** Exact semantic result category filter; null means legacy rows without one. */
  resultCategoryFilter?: RequestResultCategory | null;
  /** Exact display endpoint filter (path without its query string). */
  endpointFilter?: string;
  /** Exact HTTP status code filter (100–599). */
  statusCodeFilter?: number;
  /** Exact trimmed, non-empty error summary filter. */
  errorSummaryFilter?: string;
  /** Minimum request duration filter in milliseconds (positive integer). */
  minDurationMs?: number;
  /** Exclusive maximum request duration filter in milliseconds (positive integer). */
  maxDurationMs?: number;
  /** Minimum first-token latency filter in milliseconds (positive integer). */
  minFirstTokenMs?: number;
  /** Exclusive maximum first-token latency filter in milliseconds (positive integer). */
  maxFirstTokenMs?: number;
  /** Minimum post-first-token latency filter (duration minus first token) in milliseconds. */
  minPostFirstTokenMs?: number;
  /** Exclusive maximum post-first-token latency filter in milliseconds. */
  maxPostFirstTokenMs?: number;
  /** Minimum generation rate filter in output tokens per second (positive integer). */
  minGenerationTps?: number;
  /** Exclusive maximum generation rate filter in output tokens per second (positive integer). */
  maxGenerationTps?: number;
  /** Search fallback filter: any record, a fallback outcome, or a trigger reason. */
  searchRecoveryFilter?: LogSearchRecoveryFilter;
  /** Exact Claude scene recorded for Claude requests. */
  sceneFilter?: ClaudeScene;
  /** Exact routing profile id; null means rows without a recorded profile. */
  profileIdFilter?: string | null;
  drilldown?: LogDrilldownFilter;
  onDrilldownChange: (filter: LogDrilldownFilter | undefined) => void;
  onRouteFilterChange: (route: "all" | RouteKind) => void;
  onStatusFilterChange: (status: "all" | LogStatusKind) => void;
  onHostFilterChange: (host: string) => void;
  onSearchFilterChange: (search: string) => void;
  onResponseModelFilterChange?: (model: string | null | undefined) => void;
  onKeyNameFilterChange?: (keyName: string | null | undefined) => void;
  onOutcomeFilterChange?: (outcome: StreamOutcome | null | undefined) => void;
  onResultCategoryFilterChange?: (category: RequestResultCategory | null | undefined) => void;
  onEndpointFilterChange?: (endpoint: string | undefined) => void;
  onStatusCodeFilterChange?: (statusCode: number | undefined) => void;
  onErrorSummaryFilterChange?: (errorSummary: string | undefined) => void;
  onMinDurationMsChange?: (minDurationMs: number | undefined) => void;
  onMaxDurationMsChange?: (maxDurationMs: number | undefined) => void;
  onMinFirstTokenMsChange?: (minFirstTokenMs: number | undefined) => void;
  onMaxFirstTokenMsChange?: (maxFirstTokenMs: number | undefined) => void;
  onMinPostFirstTokenMsChange?: (minPostFirstTokenMs: number | undefined) => void;
  onMaxPostFirstTokenMsChange?: (maxPostFirstTokenMs: number | undefined) => void;
  onMinGenerationTpsChange?: (minGenerationTps: number | undefined) => void;
  onMaxGenerationTpsChange?: (maxGenerationTps: number | undefined) => void;
  onSearchRecoveryFilterChange?: (filter: LogSearchRecoveryFilter | undefined) => void;
  onSceneFilterChange?: (scene: ClaudeScene | undefined) => void;
  onProfileIdFilterChange?: (profileId: string | null | undefined) => void;
  onOpenSamples: () => void;
  /** Prefills the route test form with this request and opens the routes page. */
  onPreviewRoute?: (entry: RequestLogEntry) => void;
  onLoadMore: () => void; onRetryLogs: () => void; error: string | null;
}) {
  useLogLivePauseShortcut(onToggleLivePaused);
  const [expandedLogKey, setExpandedLogKey] = useState<string | null>(null);
  // A request id carried in `#logs?…&open=<id>` (shared link, dashboard jump)
  // waits here until the row is present in the loaded window, then expands.
  const [pendingOpenId, setPendingOpenId] = useState<string | null>(() =>
    typeof window === "undefined" ? null : readOpenLogIdFromHash(window.location.hash)
  );
  // A linked request that is not in the loaded window is read by ID and shown
  // above the table; `linkedRetry` re-arms a failed lookup.
  const [linkedEntry, setLinkedEntry] = useState<RequestLogEntry | null>(null);
  const [linkedError, setLinkedError] = useState<string | null>(null);
  const [linkedRetry, setLinkedRetry] = useState(0);
  const linkedLookupRef = useRef<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterPanelUp, setFilterPanelUp] = useState(false);
  const filterOptionsRef = useRef<HTMLDetailsElement>(null);
  const filterPanelRef = useRef<HTMLDivElement>(null);
  const [showAllColumns, setShowAllColumns] = useState(true);
  const [exportAllState, setExportAllState] = useState<
    | { status: "idle" }
    | { status: "running"; loaded: number; format: "csv" | "json" }
    | { status: "done"; count: number; truncated: boolean; total: number; format: "csv" | "json" }
    | { status: "error"; message: string; format: "csv" | "json" }
  >({ status: "idle" });
  const keyboardHintId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const narrowViewport = useNarrowViewport();
  const initialRender = useRef(true);
  useEffect(() => { initialRender.current = false; }, []);
  // The advanced filter panel is a popover on desktop; Escape or a click outside
  // closes it without disturbing an open CustomSelect menu portal.
  useEffect(() => {
    if (!filtersOpen) return undefined;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setFiltersOpen(false);
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || filterOptionsRef.current?.contains(target)) return;
      if ((target as Element).closest?.(".custom-select-menu")) return;
      setFiltersOpen(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [filtersOpen]);
  // Keep the desktop popover inside short viewports: flip above the toolbar
  // when there is not enough room below, and cap the panel height to the side
  // it opens on. Mobile keeps its static in-flow panel untouched.
  useLayoutEffect(() => {
    if (!filtersOpen) {
      setFilterPanelUp(false);
      if (filterPanelRef.current) filterPanelRef.current.style.maxHeight = "";
      return undefined;
    }
    const update = () => {
      const panel = filterPanelRef.current;
      const toolbar = filterOptionsRef.current?.closest<HTMLElement>(".logs-toolbar");
      if (!panel || !toolbar) return;
      const mobile = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px)").matches;
      if (mobile) {
        panel.style.maxHeight = "";
        setFilterPanelUp(false);
        return;
      }
      const rect = toolbar.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const up = below < 220 && above > below;
      setFilterPanelUp(up);
      const limit = Math.min(560, window.innerHeight * 0.7, up ? above : below);
      panel.style.maxHeight = `${Math.max(0, limit)}px`;
    };
    update();
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      if (filterPanelRef.current) filterPanelRef.current.style.maxHeight = "";
    };
  }, [filtersOpen]);
  const logGroups = useMemo(() => groupLogAnimations(logs), [logs]);
  const previousLogs = useRef(logs);
  const tailTrim = useMemo(() => isLogTailTrim(previousLogs.current, logs), [logs]);
  useLayoutEffect(() => { previousLogs.current = logs; }, [logs]);
  const effectiveRowTransition = reduceMotion ? REDUCED_MOTION_TRANSITION : ROW_SPRING_TRANSITION;
  const effectiveDetailTransition = reduceMotion ? REDUCED_MOTION_TRANSITION : detailTransition;
  const {
    handleLogScroll,
    handleMobileLogScroll,
    mobileListRef,
    scrollToLatest,
    tableBodyRef,
    unseenLogCount
  } = useLogTableScroll({
    hasMoreLogs,
    hasStaleLogs,
    isLoadingLogs,
    isLoadingMoreLogs,
    logs,
    narrowViewport,
    onLoadMore
  });
  const profileFilterLabel = (profileId: string | null) => profileId
    ? profileOptions?.find((option) => option.value === profileId)?.label ?? profileId
    : "未记录档案";
  const hasActiveFilters = Boolean(drilldown) || responseModelFilter !== undefined || keyNameFilter !== undefined || outcomeFilter !== undefined || resultCategoryFilter !== undefined || endpointFilter !== undefined || statusCodeFilter !== undefined || errorSummaryFilter !== undefined || minDurationMs !== undefined || maxDurationMs !== undefined || minFirstTokenMs !== undefined || maxFirstTokenMs !== undefined || minPostFirstTokenMs !== undefined || maxPostFirstTokenMs !== undefined || minGenerationTps !== undefined || maxGenerationTps !== undefined || searchRecoveryFilter !== undefined || sceneFilter !== undefined || profileIdFilter !== undefined || routeFilter !== "all" || statusFilter !== "all" || hostFilter !== ALL_HOSTS_FILTER || searchFilter.trim().length > 0;
  const advancedFilterSummary = [
    responseModelFilter !== undefined ? `响应模型：${responseModelFilter ?? "未识别模型"}` : null,
    keyNameFilter !== undefined ? `凭据：${keyNameFilter ?? "未标注凭据"}` : null,
    profileIdFilter !== undefined ? `档案：${profileFilterLabel(profileIdFilter)}` : null,
    outcomeFilter !== undefined ? `结果：${streamOutcomeLabel(outcomeFilter)}` : null,
    resultCategoryFilter !== undefined ? `结果类别：${requestResultCategoryLabel(resultCategoryFilter)}` : null,
    endpointFilter !== undefined ? `端点：${endpointFilter}` : null,
    statusCodeFilter !== undefined ? `状态码：${statusCodeFilter}` : null,
    errorSummaryFilter !== undefined ? `错误：${errorSummaryFilter}` : null,
    minDurationMs !== undefined ? `耗时 ≥ ${formatDurationMs(minDurationMs)}` : null,
    maxDurationMs !== undefined ? `耗时 < ${formatDurationMs(maxDurationMs)}` : null,
    minFirstTokenMs !== undefined ? `首响应 ≥ ${formatDurationMs(minFirstTokenMs)}` : null,
    maxFirstTokenMs !== undefined ? `首响应 < ${formatDurationMs(maxFirstTokenMs)}` : null,
    minPostFirstTokenMs !== undefined ? `首响应后耗时 ≥ ${formatDurationMs(minPostFirstTokenMs)}` : null,
    maxPostFirstTokenMs !== undefined ? `首响应后耗时 < ${formatDurationMs(maxPostFirstTokenMs)}` : null,
    minGenerationTps !== undefined ? `生成速度 ≥ ${minGenerationTps} tok/s` : null,
    maxGenerationTps !== undefined ? `生成速度 < ${maxGenerationTps} tok/s` : null,
    searchRecoveryFilter !== undefined ? `搜索回退：${logSearchRecoveryFilterLabel(searchRecoveryFilter)}` : null,
    sceneFilter !== undefined ? `Claude 场景：${CLAUDE_SCENE_LABELS[sceneFilter]}` : null,
    drilldown?.model !== undefined ? `响应模型：${drilldown.model ?? "未识别模型"}` : null,
    drilldown ? "已限定时间" : null
  ].filter((item): item is string => Boolean(item));
  const activeFilterCount = advancedFilterSummary.length;
  const filterSummaryText = [
    ...advancedFilterSummary,
    routeFilter !== "all" ? routeLabel(routeFilter) : null,
    statusFilter !== "all" ? (statusFilter === "error" ? "错误" : "正常") : null,
    hostFilter !== ALL_HOSTS_FILTER ? hostFilter : null
  ].filter((item): item is string => Boolean(item)).join(" · ") || "通道 / 状态 / 上游";
  const activePreset = activeLogTimePreset(drilldown);
  const pickerDates = useMemo(() => logDrilldownDateInputs(drilldown), [drilldown]);
  // The loaded window supplies endpoint choices; the active filter stays listed
  // even when the current page has no matching rows left.
  const endpointOptions = useMemo(() => {
    const endpoints = new Set<string>();
    for (const entry of logs) endpoints.add(entry.endpoint);
    if (endpointFilter !== undefined) endpoints.add(endpointFilter);
    return [...endpoints].sort((left, right) => left.localeCompare(right));
  }, [logs, endpointFilter]);
  // useCallback not for this function's own sake: LogMobileCard is memoized, so
  // a fresh onToggle identity on every render would defeat the memo and rerender
  // every collapsed card at each stagger tick. Only refs and the stable
  // setState are read here, so the empty deps are exact.
  const toggleLog = useCallback((logKey: string) => {
    // 记录移动列表当前滚动位置,展开详情后恢复,避免内容下推导致视口跑掉。
    const previousScrollTop = mobileListRef.current?.scrollTop ?? null;
    setPendingOpenId(null);
    setExpandedLogKey((currentKey) => currentKey === logKey ? null : logKey);
    if (previousScrollTop !== null) {
      window.requestAnimationFrame(() => {
        const list = mobileListRef.current;
        if (list) {
          list.scrollTop = previousScrollTop;
        }
      });
    }
  }, []);

  // A shared `#logs?open=<id>` link expands its row once the log is loaded.
  useEffect(() => {
    if (pendingOpenId === null) return;
    const match = logs.find((entry) => entry.request_id === pendingOpenId);
    if (!match) return;
    setExpandedLogKey(logEntryKey(match));
    setPendingOpenId(null);
  }, [pendingOpenId, logs]);

  const pendingInWindow = useMemo(
    () => pendingOpenId !== null && logs.some((entry) => entry.request_id === pendingOpenId),
    [pendingOpenId, logs]
  );

  // A shared link can name a request outside the loaded window (or filtered
  // out of it). Read it by ID so the deep link still opens the inspector, and
  // hand back to the table row as soon as the entry appears in the window.
  useEffect(() => {
    if (pendingOpenId === null) {
      linkedLookupRef.current = null;
      setLinkedEntry(null);
      setLinkedError(null);
      return;
    }
    if (pendingInWindow) {
      setLinkedEntry(null);
      setLinkedError(null);
      return;
    }
    if (isLoadingLogs || linkedLookupRef.current === pendingOpenId) return;
    const controller = new AbortController();
    api<RequestLogEntry>(`/api/logs/${encodeURIComponent(pendingOpenId)}`, { signal: controller.signal })
      .then((entry) => {
        if (controller.signal.aborted) return;
        linkedLookupRef.current = pendingOpenId;
        setLinkedEntry(entry);
        setLinkedError(null);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        linkedLookupRef.current = pendingOpenId;
        setLinkedEntry(null);
        setLinkedError(errorSummary(error));
      });
    return () => controller.abort();
  }, [pendingOpenId, pendingInWindow, isLoadingLogs, linkedRetry]);

  const dismissLinkedRequest = useCallback(() => {
    setPendingOpenId(null);
  }, []);

  const retryLinkedLookup = useCallback(() => {
    linkedLookupRef.current = null;
    setLinkedError(null);
    setLinkedRetry((count) => count + 1);
  }, []);

  const pinnedLinkedEntry = pendingOpenId !== null && !pendingInWindow ? linkedEntry : null;

  const expandedRequestId = useMemo(
    () => expandedLogKey === null
      ? null
      : logs.find((entry) => logEntryKey(entry) === expandedLogKey)?.request_id ?? null,
    [expandedLogKey, logs]
  );
  // Mirror the open row into the hash so the URL is the shareable inspector link.
  useEffect(() => {
    // Keep a pending `open` id in the address bar while its row is still loading.
    if (expandedRequestId === null && pendingOpenId !== null) return;
    writeOpenLogIdToHash(expandedRequestId);
  }, [expandedRequestId, pendingOpenId]);

  const handleRowKeyDown = useCallback((event: KeyboardEvent<HTMLTableRowElement>, logKey: string) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") {
      return;
    }

    event.preventDefault();
    toggleLog(logKey);
  }, [toggleLog]);

  // Keyboard-first log browsing: J/K walk the visible rows, / jumps to search,
  // Escape collapses the open detail. Typing in any form control is left alone.
  useEffect(() => {
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      // A modal dialog (command palette, shortcut help) owns the keyboard.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key.toLowerCase() === "j" || event.key.toLowerCase() === "k") {
        const rows = logRowTriggers();
        if (rows.length === 0) return;
        event.preventDefault();
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const activeRow = active?.closest<HTMLElement>("tr.log-row[data-log-id], .log-mobile-summary") ?? null;
        const index = activeRow ? rows.indexOf(activeRow) : -1;
        const next = event.key.toLowerCase() === "j"
          ? index < 0 ? 0 : Math.min(rows.length - 1, index + 1)
          : index < 0 ? rows.length - 1 : Math.max(0, index - 1);
        rows[next]?.focus();
        return;
      }
      if (event.key === "Escape" && expandedLogKey !== null) {
        const trigger = document.querySelector<HTMLElement>(
          ".log-table-body [aria-expanded='true'], .logs-mobile-list [aria-expanded='true']"
        );
        event.preventDefault();
        toggleLog(expandedLogKey);
        trigger?.focus({ preventScroll: true });
        return;
      }
      if (event.key === "Escape" && pinnedLinkedEntry !== null) {
        event.preventDefault();
        dismissLinkedRequest();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [expandedLogKey, toggleLog, pinnedLinkedEntry, dismissLinkedRequest]);

  // Status/filter bookkeeping must not re-diff every Motion child before the
  // displayed window changes. Keep the presence tree stable until its inputs do.
  const renderLogGroup = useCallback((group: LogGroup) => narrowViewport ? (
      group.logs.map((entry) => {
        const logKey = logEntryKey(entry);
        return (
          <LogMotionCard
            key={`mobile-${logKey}`}
            reduceMotion={reduceMotion}
            className="log-mobile-motion-item"
            initial={{ opacity: 0, y: reduceMotion ? 0 : -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={effectiveRowTransition}
            data-log-id={entry.request_id}
          >
            <LogMobileCard
              entry={entry}
              reduceMotion={reduceMotion}
              logKey={logKey}
              detailId={`mobile-log-detail-${entry.request_id}`}
              expanded={expandedLogKey === logKey}
              onToggle={toggleLog}
              onFilterHost={onHostFilterChange}
              onFilterModel={onResponseModelFilterChange}
              onFilterKeyName={onKeyNameFilterChange}
              onFilterProfileId={onProfileIdFilterChange}
              onFilterOutcome={onOutcomeFilterChange}
              onFilterResultCategory={onResultCategoryFilterChange}
              onFilterEndpoint={onEndpointFilterChange}
              onFilterStatus={onStatusCodeFilterChange}
              onFilterErrorSummary={onErrorSummaryFilterChange}
              onFilterSearchRecovery={onSearchRecoveryFilterChange}
              onFilterScene={onSceneFilterChange}
              onPreviewRoute={onPreviewRoute}
            />
          </LogMotionCard>
        );
      })
  ) : (
      group.logs.flatMap((entry) => {
        const logKey = logEntryKey(entry);
        const detailId = `desktop-log-detail-${entry.request_id}`;
        const expanded = expandedLogKey === logKey;
        const hasError = logStatusKind(entry) === "error";
        const rows = [
          <LogMotionRow
            key={logKey}
            reduceMotion={reduceMotion}
            entry={entry}
            showAllColumns={showAllColumns}
            initial={{ opacity: 0, y: reduceMotion ? 0 : -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={effectiveRowTransition}
            data-log-id={entry.request_id}
            id={`${detailId}-trigger`}
            className={`log-row is-clickable ${hasError ? "has-error" : ""}`}
            tabIndex={0}
            aria-expanded={expanded}
            aria-controls={detailId}
            aria-describedby={keyboardHintId}
            aria-label={`${hasError ? "请求异常，" : ""}${entry.status} ${routeLabel(entry.route)} ${entry.source_model ?? "未知模型"}，${expanded ? "收起详情" : "展开详情"}`}
            onClick={(event) => {
              if ((event.target as Element).closest("button, a, input, select, textarea, [role='button']")) return;
              toggleLog(logKey);
            }}
            onKeyDown={(event) => handleRowKeyDown(event, logKey)}
          />
        ];

        if (expanded) {
          rows.push(
            <MotionTr
              key={`${logKey}-detail`}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={effectiveDetailTransition}
              className="log-detail-row"
              id={detailId}
            >
              <td colSpan={showAllColumns ? 12 : 7}>
                {/* Height animates on this wrapper, not on the <tr>:
                    a row's specified height is only a minimum in
                    table layout, so the old collapse on the row did
                    nothing and the panel popped open. The rows below
                    are pushed by this div growing, which is real
                    layout motion — no `layout` on the <tr> above,
                    which would only fight it. */}
                <MotionDiv
                  className="log-detail-collapse"
                  initial={{ height: 0 }}
                  animate={{ height: "auto" }}
                  exit={{ height: 0 }}
                  transition={effectiveDetailTransition}
                >
                  <LogDetailPanel entry={entry} onFilterHost={onHostFilterChange}
                    onFilterModel={onResponseModelFilterChange}
                    onFilterKeyName={onKeyNameFilterChange}
                    onFilterProfileId={onProfileIdFilterChange}
                    onFilterOutcome={onOutcomeFilterChange}
                    onFilterResultCategory={onResultCategoryFilterChange}
                    onFilterEndpoint={onEndpointFilterChange}
                    onFilterStatus={onStatusCodeFilterChange}
                    onFilterErrorSummary={onErrorSummaryFilterChange}
                    onFilterSearchRecovery={onSearchRecoveryFilterChange}
                    onFilterScene={onSceneFilterChange}
                    onPreviewRoute={onPreviewRoute ? () => onPreviewRoute(entry) : undefined}
                    onCollapse={() => {
                    toggleLog(logKey);
                    document.getElementById(`${detailId}-trigger`)?.focus({ preventScroll: true });
                  }} />
                </MotionDiv>
              </td>
            </MotionTr>
          );
        }

        return rows;
      })
  ), [narrowViewport, expandedLogKey, reduceMotion, effectiveRowTransition, effectiveDetailTransition, toggleLog, handleRowKeyDown, keyboardHintId, showAllColumns, onHostFilterChange, onResponseModelFilterChange, onKeyNameFilterChange, onProfileIdFilterChange, onOutcomeFilterChange, onResultCategoryFilterChange, onEndpointFilterChange, onStatusCodeFilterChange, onErrorSummaryFilterChange, onSearchRecoveryFilterChange, onSceneFilterChange, onPreviewRoute]);

  const renderedLogs = useMemo(() => {
    // An exact tail trim cannot move surviving groups. All other changes retain
    // presence-driven measurement, including the final frame of a group exit.
    return <AnimatePresence initial={false} presenceAffectsLayout={!tailTrim}>
      {logGroups.map((group) => <LogAnimationGroup key={group.key} group={group}
        render={renderLogGroup} initial={!initialRender.current} />)}
    </AnimatePresence>;
  }, [logGroups, renderLogGroup, tailTrim]);

  function exportFilters(): LogExportFilters {
    return {
      route: routeFilter,
      status: statusFilter,
      host: hostFilter === ALL_HOSTS_FILTER ? null : hostFilter,
      search: searchFilter,
      ...(responseModelFilter !== undefined ? { responseModel: responseModelFilter } : {}),
      ...(keyNameFilter !== undefined ? { keyName: keyNameFilter } : {}),
      ...(profileIdFilter !== undefined ? { profileId: profileIdFilter } : {}),
      ...(outcomeFilter !== undefined ? { outcome: outcomeFilter } : {}),
      ...(resultCategoryFilter !== undefined ? { resultCategory: resultCategoryFilter } : {}),
      ...(endpointFilter !== undefined ? { endpoint: endpointFilter } : {}),
      ...(statusCodeFilter !== undefined ? { statusCode: statusCodeFilter } : {}),
      ...(errorSummaryFilter !== undefined ? { errorSummary: errorSummaryFilter } : {}),
      ...(minDurationMs !== undefined ? { minDurationMs } : {}),
      ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
      ...(minFirstTokenMs !== undefined ? { minFirstTokenMs } : {}),
      ...(maxFirstTokenMs !== undefined ? { maxFirstTokenMs } : {}),
      ...(minPostFirstTokenMs !== undefined ? { minPostFirstTokenMs } : {}),
      ...(maxPostFirstTokenMs !== undefined ? { maxPostFirstTokenMs } : {}),
      ...(minGenerationTps !== undefined ? { minGenerationTps } : {}),
      ...(maxGenerationTps !== undefined ? { maxGenerationTps } : {}),
      ...(searchRecoveryFilter !== undefined ? { searchRecovery: searchRecoveryFilter } : {}),
      ...(sceneFilter !== undefined ? { scene: sceneFilter } : {}),
      ...(drilldown ? { drilldown } : {})
    };
  }

  /** Current filters in the /api/logs/recent query vocabulary, for cursor paging. */
  function exportAllQuery() {
    return {
      route: routeFilter,
      status: statusFilter,
      host: hostFilter,
      search: searchFilter,
      responseModel: responseModelFilter,
      keyName: keyNameFilter,
      outcome: outcomeFilter,
      resultCategory: resultCategoryFilter,
      endpoint: endpointFilter,
      statusCode: statusCodeFilter,
      errorSummary: errorSummaryFilter,
      minDurationMs,
      maxDurationMs,
      minFirstTokenMs,
      maxFirstTokenMs,
      minPostFirstTokenMs,
      maxPostFirstTokenMs,
      minGenerationTps,
      maxGenerationTps,
      searchRecovery: searchRecoveryFilter,
      scene: sceneFilter,
      profileId: profileIdFilter,
      drilldown,
      limit: LOG_EXPORT_ALL_PAGE_SIZE,
      offset: 0
    };
  }

  async function exportAllLogs(format: "csv" | "json") {
    if (exportAllState.status === "running") return;
    setExportAllState({ status: "running", loaded: 0, format });
    try {
      const query = exportAllQuery();
      const collection = await collectLogPages(
        (beforeSequence) => fetchLogPage({ ...query, beforeSequence }),
        { onProgress: (loaded) => setExportAllState({ status: "running", loaded, format }) }
      );
      if (collection.entries.length > 0) {
        if (format === "json") downloadLogExport(collection.entries, exportFilters());
        else downloadLogCsv(collection.entries);
      }
      setExportAllState({
        status: "done",
        count: collection.entries.length,
        truncated: collection.truncated,
        total: collection.total,
        format
      });
    } catch (cause) {
      setExportAllState({ status: "error", message: errorSummary(cause), format });
    }
  }

  /** The live filter state in the same vocabulary as the shareable log URL. */
  function currentFilters(): LogFilterState {
    return {
      route: routeFilter,
      status: statusFilter,
      host: hostFilter,
      search: searchFilter,
      ...(responseModelFilter !== undefined ? { responseModel: responseModelFilter } : {}),
      ...(keyNameFilter !== undefined ? { keyName: keyNameFilter } : {}),
      ...(profileIdFilter !== undefined ? { profileId: profileIdFilter } : {}),
      ...(outcomeFilter !== undefined ? { outcome: outcomeFilter } : {}),
      ...(resultCategoryFilter !== undefined ? { resultCategory: resultCategoryFilter } : {}),
      ...(endpointFilter !== undefined ? { endpoint: endpointFilter } : {}),
      ...(statusCodeFilter !== undefined ? { statusCode: statusCodeFilter } : {}),
      ...(errorSummaryFilter !== undefined ? { errorSummary: errorSummaryFilter } : {}),
      ...(minDurationMs !== undefined ? { minDurationMs } : {}),
      ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
      ...(minFirstTokenMs !== undefined ? { minFirstTokenMs } : {}),
      ...(maxFirstTokenMs !== undefined ? { maxFirstTokenMs } : {}),
      ...(minPostFirstTokenMs !== undefined ? { minPostFirstTokenMs } : {}),
      ...(maxPostFirstTokenMs !== undefined ? { maxPostFirstTokenMs } : {}),
      ...(minGenerationTps !== undefined ? { minGenerationTps } : {}),
      ...(maxGenerationTps !== undefined ? { maxGenerationTps } : {}),
      ...(searchRecoveryFilter !== undefined ? { searchRecovery: searchRecoveryFilter } : {}),
      ...(sceneFilter !== undefined ? { scene: sceneFilter } : {}),
      ...(drilldown ? { drilldown } : {})
    };
  }

  function applySavedView(view: LogSavedView) {
    if (onApplyLogView) {
      onApplyLogView(view.filters);
      return;
    }
    const saved = view.filters;
    onRouteFilterChange(saved.route);
    onStatusFilterChange(saved.status);
    onHostFilterChange(saved.host);
    onSearchFilterChange(saved.search);
    onResponseModelFilterChange?.(saved.responseModel);
    onKeyNameFilterChange?.(saved.keyName);
    onProfileIdFilterChange?.(saved.profileId);
    onOutcomeFilterChange?.(saved.outcome);
    onResultCategoryFilterChange?.(saved.resultCategory);
    onEndpointFilterChange?.(saved.endpoint);
    onStatusCodeFilterChange?.(saved.statusCode);
    onErrorSummaryFilterChange?.(saved.errorSummary);
    onMinDurationMsChange?.(saved.minDurationMs);
    onMaxDurationMsChange?.(saved.maxDurationMs);
    onMinFirstTokenMsChange?.(saved.minFirstTokenMs);
    onMaxFirstTokenMsChange?.(saved.maxFirstTokenMs);
    onMinPostFirstTokenMsChange?.(saved.minPostFirstTokenMs);
    onMaxPostFirstTokenMsChange?.(saved.maxPostFirstTokenMs);
    onMinGenerationTpsChange?.(saved.minGenerationTps);
    onMaxGenerationTpsChange?.(saved.maxGenerationTps);
    onSearchRecoveryFilterChange?.(saved.searchRecovery);
    onSceneFilterChange?.(saved.scene);
    onDrilldownChange(saved.drilldown);
  }

  function filterLink(): string {
    const query = logFiltersToQuery(currentFilters());
    return `${window.location.origin}${window.location.pathname}${window.location.search}#logs${query ? `?${query}` : ""}`;
  }

  function clearFilters() {
    onRouteFilterChange("all");
    onStatusFilterChange("all");
    onHostFilterChange(ALL_HOSTS_FILTER);
    onSearchFilterChange("");
    onResponseModelFilterChange?.(undefined);
    onKeyNameFilterChange?.(undefined);
    onProfileIdFilterChange?.(undefined);
    onOutcomeFilterChange?.(undefined);
    onResultCategoryFilterChange?.(undefined);
    onEndpointFilterChange?.(undefined);
    onStatusCodeFilterChange?.(undefined);
    onErrorSummaryFilterChange?.(undefined);
    onMinDurationMsChange?.(undefined);
    onMaxDurationMsChange?.(undefined);
    onMinFirstTokenMsChange?.(undefined);
    onMaxFirstTokenMsChange?.(undefined);
    onMinPostFirstTokenMsChange?.(undefined);
    onMaxPostFirstTokenMsChange?.(undefined);
    onMinGenerationTpsChange?.(undefined);
    onMaxGenerationTpsChange?.(undefined);
    onSearchRecoveryFilterChange?.(undefined);
    onSceneFilterChange?.(undefined);
    clearDrilldown();
  }

  function clearDrilldown() {
    onDrilldownChange(undefined);
    searchInputRef.current?.focus({ preventScroll: true });
  }

  function removeFilter(update: () => void) {
    update();
    searchInputRef.current?.focus({ preventScroll: true });
  }

  return (
    <>
      <div className="page-header">
        <div>
          <p className="eyebrow">流量日志</p>
          <h2>请求日志</h2>
          {!narrowViewport && <span className="log-keyboard-hint" id={keyboardHintId}>J / K 移动 · Enter / 空格 展开 · / 搜索 · P 暂停 · Esc 收起</span>}
        </div>
        <div className="logs-page-actions">
          {onToggleLivePaused && (
            <LogLivePauseButton
              livePaused={livePaused}
              pausedLiveCount={pausedLiveCount}
              onToggle={onToggleLivePaused}
            />
          )}
          <button type="button" className="btn btn-sm" onClick={onOpenSamples}>样本概览</button>
          <button
            type="button"
            className="btn btn-sm logs-export-json"
            disabled={logs.length === 0}
            title="下载当前已加载记录的脱敏诊断 JSON（不含正文、请求头、凭据与自由文本错误）"
            onClick={() => downloadLogExport(logs, exportFilters())}
          >
            导出 JSON
          </button>
          <button
            type="button"
            className="btn btn-sm logs-export-csv"
            disabled={logs.length === 0}
            title="下载当前已加载记录的脱敏 CSV（与 JSON 导出同一白名单，不含正文、请求头、凭据与自由文本错误）"
            onClick={() => downloadLogCsv(logs)}
          >
            导出 CSV
          </button>
          <button
            type="button"
            className="btn btn-sm logs-export-all-json"
            disabled={exportAllState.status === "running" || !hasMoreLogs}
            title={hasMoreLogs
              ? `按当前筛选分页读取全部匹配记录并导出脱敏诊断 JSON（最多 ${LOG_EXPORT_ALL_MAX_ROWS} 条，不含正文、请求头、凭据与自由文本错误）`
              : "当前筛选结果已全部加载，可直接导出"}
            onClick={() => void exportAllLogs("json")}
          >
            {exportAllState.status === "running" && exportAllState.format === "json"
              ? `导出中 ${exportAllState.loaded}...`
              : "导出全部 JSON"}
          </button>
          <button
            type="button"
            className="btn btn-sm logs-export-all-csv"
            disabled={exportAllState.status === "running" || !hasMoreLogs}
            title={hasMoreLogs
              ? `按当前筛选分页读取全部匹配记录并导出脱敏 CSV（最多 ${LOG_EXPORT_ALL_MAX_ROWS} 条，不含正文、请求头、凭据与自由文本错误）`
              : "当前筛选结果已全部加载，可直接导出"}
            onClick={() => void exportAllLogs("csv")}
          >
            {exportAllState.status === "running" && exportAllState.format === "csv"
              ? `导出中 ${exportAllState.loaded}...`
              : "导出全部 CSV"}
          </button>
          <CopyActionButton
            className="logs-copy-filter-link"
            ariaLabel="复制当前筛选链接"
            idleText="复制筛选链接"
            copiedText="已复制"
            copiedStatus="已复制筛选链接"
            getText={filterLink}
          />
          {!narrowViewport && <button type="button" className="btn btn-sm"
            aria-pressed={showAllColumns} onClick={() => setShowAllColumns((value) => !value)}>
            {showAllColumns ? "精简列" : "完整列"}
          </button>}
          {/* The live region stays mounted and only its contents change: an
              aria-live element that enters the DOM already holding its text is
              normally not announced at all. */}
          <span className="logs-new-entries-live" aria-live="polite">
            <AnimatePresence initial={false}>
              {unseenLogCount > 0 && (
                <MotionSpan
                  className="logs-new-entries-motion"
                  initial={{ opacity: 0, y: reduceMotion ? 0 : -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: reduceMotion ? 0 : -3 }}
                  transition={effectiveDetailTransition}
                >
                  <button className="btn btn-sm logs-new-entries" type="button" onClick={scrollToLatest}>
                    新增 {unseenLogCount} 条 · 回到最新
                  </button>
                </MotionSpan>
              )}
            </AnimatePresence>
          </span>
          {/* Only a live burst can queue rows now (snapshot syncs and resumes
              replace outright), so the queue tops out at INSTANT_THRESHOLD and
              this is a short-lived hint at 4+ rows — about three ticks. */}
          <AnimatePresence initial={false}>
            {pendingLogCount > 3 && (
              <MotionSpan
                className="logs-queue-indicator"
                initial={{ opacity: 0, y: reduceMotion ? 0 : -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: reduceMotion ? 0 : -3 }}
                transition={effectiveDetailTransition}
              >
                <span className="logs-queue-dot" aria-hidden="true" />
                {pendingLogCount} 条待显示
              </MotionSpan>
            )}
          </AnimatePresence>
          <span className="status-pill">
            {isLoadingLogs ? "更新中 · " : hasStaleLogs ? "上次结果 · " : ""}
            显示 {logs.length} / 共 {totalLogCount} 条 · 已存储 {allLogCount} 条
          </span>
        </div>
      </div>

      {onToggleLivePaused && (
        <LogLivePausedNotice
          livePaused={livePaused}
          pausedLiveCount={pausedLiveCount}
          onToggle={onToggleLivePaused}
        />
      )}

      {(exportAllState.status === "done" || exportAllState.status === "error") && (
        <div className={`logs-export-notice ${exportAllState.status === "error" ? "is-error" : ""}`}>
          <span role={exportAllState.status === "error" ? "alert" : "status"}>
            {exportAllState.status === "error"
              ? `导出全部失败：${exportAllState.message}`
              : exportAllState.count === 0
                ? "当前筛选没有可导出的记录。"
                : `已导出全部 ${exportAllState.count} 条${exportAllState.truncated ? `（达到上限 ${LOG_EXPORT_ALL_MAX_ROWS}，服务端共匹配 ${exportAllState.total} 条）` : ""}。`}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => setExportAllState({ status: "idle" })}>关闭</button>
        </div>
      )}

      <div className="logs-toolbar">
        {drilldown && <div className="logs-drilldown-filters" role="group" aria-label="统计下钻筛选">
          <CustomSelect
            label="响应模型"
            value={drilldown.model === undefined ? "all" : "selected"}
            options={[
              ...(drilldown.model === undefined ? [] : [{
                value: "selected", label: drilldown.model ?? "未识别模型", meta: "有效响应模型 · 精确匹配"
              }]),
              { value: "all", label: "全部响应模型", meta: "保留时间范围及其他筛选" }
            ]}
            onChange={(value) => {
              if (value === "all") onDrilldownChange({ ...drilldown, model: undefined });
            }}
            wide
          />
          <CustomSelect
            label="开始时间范围"
            value="selected"
            options={[
              { value: "selected", ...logDrilldownRange(drilldown) },
              { value: "all", label: "移除时间与模型限定", meta: "保留通道、状态、上游和搜索条件" }
            ]}
            onChange={(value) => { if (value === "all") clearDrilldown(); }}
            wide
          />
        </div>}

        <label className="logs-search">
          <span className="logs-search-label">搜索</span>
          <input
            ref={searchInputRef}
            className="logs-search-input"
            type="search"
            value={searchFilter}
            placeholder="模型 / 请求 ID / 档案 / 凭据 / 错误"
            title="可搜索请求 ID、模型、通道、方法、端点、上游 Host、档案、凭据、错误摘要、状态码与结果"
            aria-label="搜索日志"
            onChange={(event) => onSearchFilterChange(event.target.value)}
          />
        </label>
        <div className="logs-primary-filters" role="group" aria-label="通道与状态筛选">
          <CustomSelect
            label="通道"
            value={routeFilter}
            options={logRouteFilterOptions(logCounts)}
            onChange={(value) => onRouteFilterChange(value as "all" | RouteKind)}
          />
          <CustomSelect
            label="状态"
            value={statusFilter}
            options={logStatusFilterOptions(statusCounts)}
            onChange={(value) => onStatusFilterChange(value as "all" | LogStatusKind)}
          />
        </div>
        <div className="logs-time-presets" role="group" aria-label="快捷时间范围">
          {LOG_TIME_PRESETS.map((preset) => {
            const active = activePreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`logs-time-preset ${active ? "is-active" : ""}`}
                aria-pressed={active}
                onClick={() => onDrilldownChange(applyLogTimePreset(drilldown, preset, Date.now()))}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        <DateRangePicker
          from={pickerDates.from}
          to={pickerDates.to}
          triggerLabel={drilldown?.calendar_tz ? undefined : "选择日期"}
          active={Boolean(drilldown?.calendar_tz)}
          onApply={(from, to) => onDrilldownChange(applyLogDateRange(drilldown, from, to))}
        />
        <div className="log-error-filter-field">
          <span className="log-error-filter-label" aria-hidden="true" />
          <button
            className={`log-error-filter ${statusFilter === "error" ? "is-active" : ""}`}
            type="button"
            aria-pressed={statusFilter === "error"}
            onClick={() => onStatusFilterChange(statusFilter === "error" ? "all" : "error")}
          >
            <span className="log-error-filter-dot" aria-hidden="true" />
            {statusFilter === "error" ? "全部状态" : "只看错误"}
          </button>
        </div>

        <details
          ref={filterOptionsRef}
          className={`logs-filter-options ${filterPanelUp ? "is-up" : ""}`}
          open={filtersOpen}
          onToggle={(event) => setFiltersOpen(event.currentTarget.open)}
        >
          <summary>
            <span>更多筛选</span>
            {activeFilterCount > 0 && <span className="logs-filter-count">{activeFilterCount}</span>}
            <span className="visually-hidden">{filterSummaryText}</span>
          </summary>
          <div className="logs-filter-panel" ref={filterPanelRef}>
            <div className="logs-filter-panel-head">
              <strong>高级筛选</strong>
              <button type="button" className="btn btn-sm logs-filter-close" onClick={() => setFiltersOpen(false)}>收起</button>
            </div>
            <div className="logs-filter-groups">
              <section className="logs-filter-group" aria-label="来源">
                <h4>来源</h4>
                <div className="logs-filter-group-fields">
                  <CustomSelect
                    label="上游 Host"
                    value={hostFilter}
                    options={[
                      // The host rows come from the filtered host facet, so the "all"
                      // entry has to be their sum. allLogCount is the whole-database
                      // count and belongs in the stored-rows line, not here.
                      { value: ALL_HOSTS_FILTER, label: "全部上游", count: hostOptions.reduce((total, host) => total + host.total, 0) },
                      ...hostOptions.map((host) => ({ value: host.host, label: host.host, count: host.total }))
                    ]}
                    onChange={onHostFilterChange}
                    wide
                  />
                  <CustomSelect
                    label="端点"
                    value={endpointFilter ?? "all"}
                    options={[
                      { value: "all", label: "全部端点" },
                      ...endpointOptions.map((endpoint) => ({ value: endpoint, label: endpoint }))
                    ]}
                    onChange={(value) => onEndpointFilterChange?.(value === "all" ? undefined : value)}
                    wide
                  />
                  <CustomSelect
                    label="档案"
                    value={profileIdFilter === undefined ? "all" : profileIdFilter ?? ""}
                    options={[
                      { value: "all", label: "全部档案" },
                      ...(profileOptions ?? []).map((option) => ({ value: option.value, label: option.label, meta: option.meta })),
                      { value: "", label: "未记录档案" },
                      ...(profileIdFilter && !(profileOptions ?? []).some((option) => option.value === profileIdFilter)
                        ? [{ value: profileIdFilter, label: profileIdFilter, meta: "已不在配置" }]
                        : [])
                    ]}
                    onChange={(value) => onProfileIdFilterChange?.(value === "all" ? undefined : value === "" ? null : value)}
                  />
                  <CustomSelect
                    label="响应模型"
                    value={responseModelFilter === undefined ? "all" : responseModelFilter ?? ""}
                    options={modelFilterSelectOptions(
                      modelCounts,
                      responseModelFilter,
                      (option) => option.total,
                      modelCounts.reduce((total, option) => total + option.total, 0)
                    )}
                    onChange={(value) => onResponseModelFilterChange?.(value === "all" ? undefined : value === "" ? null : value)}
                  />
                </div>
              </section>
              <section className="logs-filter-group" aria-label="结果">
                <h4>结果</h4>
                <div className="logs-filter-group-fields">
                  <CustomSelect
                    label="结果"
                    value={outcomeFilter === undefined ? "all" : outcomeFilter ?? ""}
                    options={[
                      { value: "all", label: "全部结果" },
                      ...STREAM_OUTCOMES.map((outcome) => ({ value: outcome, label: streamOutcomeLabel(outcome) })),
                      { value: "", label: "未记录结果" }
                    ]}
                    onChange={(value) => onOutcomeFilterChange?.(value === "all" ? undefined : value === "" ? null : value as StreamOutcome)}
                  />
                  <CustomSelect
                    label="结果类别"
                    value={resultCategoryFilter === undefined ? "all" : resultCategoryFilter ?? ""}
                    options={[
                      { value: "all", label: "全部结果类别" },
                      ...REQUEST_RESULT_CATEGORIES.map((category) => ({ value: category, label: requestResultCategoryLabel(category) })),
                      { value: "", label: "未记录类别" }
                    ]}
                    onChange={(value) => onResultCategoryFilterChange?.(value === "all" ? undefined : value === "" ? null : value as RequestResultCategory)}
                  />
                  <CustomSelect
                    label="搜索回退"
                    value={searchRecoveryFilter ?? "all"}
                    options={[
                      { value: "all", label: "全部搜索回退" },
                      ...LOG_SEARCH_RECOVERY_FILTERS.map((filter) => ({ value: filter, label: logSearchRecoveryFilterLabel(filter) }))
                    ]}
                    onChange={(value) => onSearchRecoveryFilterChange?.(value === "all" ? undefined : value as LogSearchRecoveryFilter)}
                  />
                  <CustomSelect
                    label="状态码"
                    value={statusCodeFilter === undefined ? "all" : String(statusCodeFilter)}
                    options={[
                      { value: "all", label: "全部状态码" },
                      ...STATUS_CODE_FILTER_OPTIONS.map((code) => ({ value: String(code), label: String(code) })),
                      ...(statusCodeFilter !== undefined && !STATUS_CODE_FILTER_OPTIONS.includes(statusCodeFilter)
                        ? [{ value: String(statusCodeFilter), label: String(statusCodeFilter) }]
                        : [])
                    ]}
                    onChange={(value) => onStatusCodeFilterChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="Claude 场景"
                    value={sceneFilter ?? "all"}
                    options={[
                      { value: "all", label: "全部场景" },
                      ...CLAUDE_SCENES.map((scene) => ({ value: scene, label: CLAUDE_SCENE_LABELS[scene], meta: scene }))
                    ]}
                    onChange={(value) => onSceneFilterChange?.(value === "all" ? undefined : isClaudeScene(value) ? value : undefined)}
                  />
                </div>
              </section>
              <section className="logs-filter-group logs-filter-group-latency" aria-label="耗时与速度">
                <h4>耗时与速度</h4>
                <div className="logs-filter-group-fields">
                  <CustomSelect
                    label="最小耗时"
                    value={minDurationMs === undefined ? "all" : String(minDurationMs)}
                    options={[
                      { value: "all", label: "全部耗时" },
                      { value: "1000", label: "≥ 1 秒" },
                      { value: "5000", label: "≥ 5 秒" },
                      { value: "30000", label: "≥ 30 秒" },
                      ...(minDurationMs !== undefined && ![1000, 5000, 30000].includes(minDurationMs)
                        ? [{ value: String(minDurationMs), label: `≥ ${formatDurationMs(minDurationMs)}` }]
                        : [])
                    ]}
                    onChange={(value) => onMinDurationMsChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="最大耗时"
                    value={maxDurationMs === undefined ? "all" : String(maxDurationMs)}
                    options={[
                      { value: "all", label: "全部耗时" },
                      { value: "100", label: "< 100ms" },
                      { value: "1000", label: "< 1 秒" },
                      { value: "5000", label: "< 5 秒" },
                      ...(maxDurationMs !== undefined && ![100, 1000, 5000].includes(maxDurationMs)
                        ? [{ value: String(maxDurationMs), label: `< ${formatDurationMs(maxDurationMs)}` }]
                        : [])
                    ]}
                    onChange={(value) => onMaxDurationMsChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="最小首响应"
                    value={minFirstTokenMs === undefined ? "all" : String(minFirstTokenMs)}
                    options={[
                      { value: "all", label: "全部首响应" },
                      { value: "500", label: "≥ 500ms" },
                      { value: "1000", label: "≥ 1 秒" },
                      { value: "3000", label: "≥ 3 秒" },
                      { value: "10000", label: "≥ 10 秒" },
                      ...(minFirstTokenMs !== undefined && ![500, 1000, 3000, 10000].includes(minFirstTokenMs)
                        ? [{ value: String(minFirstTokenMs), label: `≥ ${formatDurationMs(minFirstTokenMs)}` }]
                        : [])
                    ]}
                    onChange={(value) => onMinFirstTokenMsChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="最大首响应"
                    value={maxFirstTokenMs === undefined ? "all" : String(maxFirstTokenMs)}
                    options={[
                      { value: "all", label: "全部首响应" },
                      { value: "100", label: "< 100ms" },
                      { value: "500", label: "< 500ms" },
                      { value: "1000", label: "< 1 秒" },
                      { value: "3000", label: "< 3 秒" },
                      ...(maxFirstTokenMs !== undefined && ![100, 500, 1000, 3000].includes(maxFirstTokenMs)
                        ? [{ value: String(maxFirstTokenMs), label: `< ${formatDurationMs(maxFirstTokenMs)}` }]
                        : [])
                    ]}
                    onChange={(value) => onMaxFirstTokenMsChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="最小首响应后耗时"
                    value={minPostFirstTokenMs === undefined ? "all" : String(minPostFirstTokenMs)}
                    options={[
                      { value: "all", label: "全部首响应后耗时" },
                      { value: "500", label: "≥ 500ms" },
                      { value: "1000", label: "≥ 1 秒" },
                      { value: "3000", label: "≥ 3 秒" },
                      { value: "10000", label: "≥ 10 秒" },
                      ...(minPostFirstTokenMs !== undefined && ![500, 1000, 3000, 10000].includes(minPostFirstTokenMs)
                        ? [{ value: String(minPostFirstTokenMs), label: `≥ ${formatDurationMs(minPostFirstTokenMs)}` }]
                        : [])
                    ]}
                    onChange={(value) => onMinPostFirstTokenMsChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="最大首响应后耗时"
                    value={maxPostFirstTokenMs === undefined ? "all" : String(maxPostFirstTokenMs)}
                    options={[
                      { value: "all", label: "全部首响应后耗时" },
                      { value: "100", label: "< 100ms" },
                      { value: "500", label: "< 500ms" },
                      { value: "1000", label: "< 1 秒" },
                      { value: "3000", label: "< 3 秒" },
                      ...(maxPostFirstTokenMs !== undefined && ![100, 500, 1000, 3000].includes(maxPostFirstTokenMs)
                        ? [{ value: String(maxPostFirstTokenMs), label: `< ${formatDurationMs(maxPostFirstTokenMs)}` }]
                        : [])
                    ]}
                    onChange={(value) => onMaxPostFirstTokenMsChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="最小生成速度"
                    value={minGenerationTps === undefined ? "all" : String(minGenerationTps)}
                    options={[
                      { value: "all", label: "全部生成速度" },
                      { value: "10", label: "≥ 10 tok/s" },
                      { value: "30", label: "≥ 30 tok/s" },
                      { value: "60", label: "≥ 60 tok/s" },
                      { value: "120", label: "≥ 120 tok/s" },
                      ...(minGenerationTps !== undefined && ![10, 30, 60, 120].includes(minGenerationTps)
                        ? [{ value: String(minGenerationTps), label: `≥ ${minGenerationTps} tok/s` }]
                        : [])
                    ]}
                    onChange={(value) => onMinGenerationTpsChange?.(value === "all" ? undefined : Number(value))}
                  />
                  <CustomSelect
                    label="最大生成速度"
                    value={maxGenerationTps === undefined ? "all" : String(maxGenerationTps)}
                    options={[
                      { value: "all", label: "全部生成速度" },
                      { value: "10", label: "< 10 tok/s" },
                      { value: "30", label: "< 30 tok/s" },
                      { value: "60", label: "< 60 tok/s" },
                      { value: "120", label: "< 120 tok/s" },
                      ...(maxGenerationTps !== undefined && ![10, 30, 60, 120].includes(maxGenerationTps)
                        ? [{ value: String(maxGenerationTps), label: `< ${maxGenerationTps} tok/s` }]
                        : [])
                    ]}
                    onChange={(value) => onMaxGenerationTpsChange?.(value === "all" ? undefined : Number(value))}
                  />
                </div>
              </section>
            </div>
          </div>
        </details>

        <AnimatePresence initial={false}>
          {hasActiveFilters && (
            <MotionSpan
              className="logs-clear-filters-motion"
              initial={{ opacity: 0, scale: reduceMotion ? 1 : 0.96, x: reduceMotion ? 0 : -4 }}
              animate={{ opacity: 1, scale: 1, x: 0 }}
              exit={{ opacity: 0, scale: reduceMotion ? 1 : 0.98, x: reduceMotion ? 0 : -3 }}
              transition={effectiveDetailTransition}
            >
              <button className="btn btn-sm logs-clear-filters" type="button" onClick={clearFilters}>
                清除筛选
              </button>
            </MotionSpan>
          )}
        </AnimatePresence>
        <LogSavedViews filters={currentFilters()} hasActiveFilters={hasActiveFilters} onApply={applySavedView} />
        <div className="logs-provider-counts" aria-label="提供方计数">
          <span className="route-chip codex">{PROVIDER_LABELS.openai}: {providerCounts.openai}</span>
          <span className="route-chip claude">{PROVIDER_LABELS.claude}: {providerCounts.claude}</span>
        </div>
      </div>

      {hasActiveFilters && <div className="logs-filter-chips" role="group" aria-label="当前筛选，点击移除单项">
        <span>筛选范围</span>
        {routeFilter !== "all" && <button type="button" onClick={() => removeFilter(() => onRouteFilterChange("all"))} aria-label="移除通道筛选">{routeLabel(routeFilter)} ×</button>}
        {statusFilter !== "all" && <button type="button" onClick={() => removeFilter(() => onStatusFilterChange("all"))} aria-label="移除状态筛选">{statusFilter === "error" ? "错误" : "正常"} ×</button>}
        {hostFilter !== ALL_HOSTS_FILTER && <button type="button" title={hostFilter} onClick={() => removeFilter(() => onHostFilterChange(ALL_HOSTS_FILTER))} aria-label={`移除上游筛选 ${hostFilter}`}>{hostFilter} ×</button>}
        {searchFilter.trim() && <button type="button" title={searchFilter} onClick={() => removeFilter(() => onSearchFilterChange(""))} aria-label="移除搜索条件">搜索：{searchFilter} ×</button>}
        {responseModelFilter !== undefined && <button type="button" onClick={() => removeFilter(() => onResponseModelFilterChange?.(undefined))} aria-label="移除响应模型筛选">响应模型：{responseModelFilter ?? "未识别模型"} ×</button>}
        {keyNameFilter !== undefined && <button type="button" title={keyNameFilter ?? undefined} onClick={() => removeFilter(() => onKeyNameFilterChange?.(undefined))} aria-label="移除上游凭据筛选">凭据：{keyNameFilter ?? "未标注凭据"} ×</button>}
        {profileIdFilter !== undefined && <button type="button" title={profileIdFilter ?? undefined} onClick={() => removeFilter(() => onProfileIdFilterChange?.(undefined))} aria-label="移除档案筛选">档案：{profileFilterLabel(profileIdFilter)} ×</button>}
        {outcomeFilter !== undefined && <button type="button" onClick={() => removeFilter(() => onOutcomeFilterChange?.(undefined))} aria-label="移除结果筛选">结果：{streamOutcomeLabel(outcomeFilter)} ×</button>}
        {resultCategoryFilter !== undefined && <button type="button" onClick={() => removeFilter(() => onResultCategoryFilterChange?.(undefined))} aria-label="移除结果类别筛选">结果类别：{requestResultCategoryLabel(resultCategoryFilter)} ×</button>}
        {endpointFilter !== undefined && <button type="button" title={endpointFilter} onClick={() => removeFilter(() => onEndpointFilterChange?.(undefined))} aria-label="移除端点筛选">端点：{endpointFilter} ×</button>}
        {statusCodeFilter !== undefined && <button type="button" onClick={() => removeFilter(() => onStatusCodeFilterChange?.(undefined))} aria-label="移除状态码筛选">状态码：{statusCodeFilter} ×</button>}
        {errorSummaryFilter !== undefined && <button type="button" title={errorSummaryFilter} onClick={() => removeFilter(() => onErrorSummaryFilterChange?.(undefined))} aria-label="移除错误摘要筛选">错误：{errorSummaryFilter} ×</button>}
        {minDurationMs !== undefined && <button type="button" onClick={() => removeFilter(() => onMinDurationMsChange?.(undefined))} aria-label="移除最小耗时筛选">耗时 ≥ {formatDurationMs(minDurationMs)} ×</button>}
        {maxDurationMs !== undefined && <button type="button" onClick={() => removeFilter(() => onMaxDurationMsChange?.(undefined))} aria-label="移除最大耗时筛选">耗时 &lt; {formatDurationMs(maxDurationMs)} ×</button>}
        {minFirstTokenMs !== undefined && <button type="button" onClick={() => removeFilter(() => onMinFirstTokenMsChange?.(undefined))} aria-label="移除最小首响应筛选">首响应 ≥ {formatDurationMs(minFirstTokenMs)} ×</button>}
        {maxFirstTokenMs !== undefined && <button type="button" onClick={() => removeFilter(() => onMaxFirstTokenMsChange?.(undefined))} aria-label="移除最大首响应筛选">首响应 &lt; {formatDurationMs(maxFirstTokenMs)} ×</button>}
        {minPostFirstTokenMs !== undefined && <button type="button" onClick={() => removeFilter(() => onMinPostFirstTokenMsChange?.(undefined))} aria-label="移除最小首响应后耗时筛选">首响应后耗时 ≥ {formatDurationMs(minPostFirstTokenMs)} ×</button>}
        {maxPostFirstTokenMs !== undefined && <button type="button" onClick={() => removeFilter(() => onMaxPostFirstTokenMsChange?.(undefined))} aria-label="移除最大首响应后耗时筛选">首响应后耗时 &lt; {formatDurationMs(maxPostFirstTokenMs)} ×</button>}
        {minGenerationTps !== undefined && <button type="button" onClick={() => removeFilter(() => onMinGenerationTpsChange?.(undefined))} aria-label="移除最小生成速度筛选">生成速度 ≥ {minGenerationTps} tok/s ×</button>}
        {maxGenerationTps !== undefined && <button type="button" onClick={() => removeFilter(() => onMaxGenerationTpsChange?.(undefined))} aria-label="移除最大生成速度筛选">生成速度 &lt; {maxGenerationTps} tok/s ×</button>}
        {searchRecoveryFilter !== undefined && <button type="button" onClick={() => removeFilter(() => onSearchRecoveryFilterChange?.(undefined))} aria-label="移除搜索回退筛选">搜索回退：{logSearchRecoveryFilterLabel(searchRecoveryFilter)} ×</button>}
        {sceneFilter !== undefined && <button type="button" onClick={() => removeFilter(() => onSceneFilterChange?.(undefined))} aria-label="移除 Claude 场景筛选">Claude 场景：{CLAUDE_SCENE_LABELS[sceneFilter]} ×</button>}
        {drilldown?.model !== undefined && <button type="button" onClick={() => removeFilter(() => onDrilldownChange({ ...drilldown, model: undefined }))} aria-label="移除响应模型筛选">{drilldown.model ?? "未识别模型"} ×</button>}
        {drilldown && <button type="button" onClick={clearDrilldown} aria-label="移除时间与模型范围">限定时间与模型 ×</button>}
      </div>}

      {error && (
        <div className="error-banner page-error-banner" role="alert">
          <span>
            {error}
            {hasStaleLogs && " 当前结果尚未更新，下面保留上次成功加载的结果。"}
          </span>
          <button className="btn btn-sm" type="button" disabled={isLoadingLogs} onClick={onRetryLogs}>
            {isLoadingLogs ? "重试中..." : "重试日志"}
          </button>
        </div>
      )}

      {pinnedLinkedEntry && (
        <section className="logs-linked-request" aria-label="链接指向的请求">
          <div className="logs-linked-request-head">
            <strong>链接指向的请求</strong>
            <span>不在当前已加载窗口，已按请求 ID 读取</span>
          </div>
          <LogDetailPanel
            entry={pinnedLinkedEntry}
            onFilterHost={onHostFilterChange}
            onFilterKeyName={onKeyNameFilterChange}
            onFilterProfileId={onProfileIdFilterChange}
            onFilterOutcome={onOutcomeFilterChange}
            onFilterResultCategory={onResultCategoryFilterChange}
            onFilterEndpoint={onEndpointFilterChange}
            onFilterStatus={onStatusCodeFilterChange}
            onFilterErrorSummary={onErrorSummaryFilterChange}
            onFilterSearchRecovery={onSearchRecoveryFilterChange}
            onFilterScene={onSceneFilterChange}
            onPreviewRoute={onPreviewRoute ? () => onPreviewRoute(pinnedLinkedEntry) : undefined}
            onCollapse={dismissLinkedRequest}
          />
        </section>
      )}
      {linkedError && pendingOpenId !== null && !pendingInWindow && (
        <div className="error-banner page-error-banner logs-linked-request-error" role="alert">
          <span>无法按链接读取请求 {pendingOpenId}：{linkedError}</span>
          <span className="logs-linked-request-error-actions">
            <button className="btn btn-sm" type="button" onClick={retryLinkedLookup}>重试</button>
            <button className="btn btn-sm" type="button" onClick={dismissLinkedRequest}>忽略</button>
          </span>
        </div>
      )}

      {isLoadingLogs && logs.length === 0 ? (
        <div className="empty-state" role="status"><strong>正在加载日志...</strong></div>
      ) : error && logs.length === 0 ? (
        <div className="empty-state"><strong>尚无可显示的日志</strong><span>可重试加载，已选筛选条件会保留。</span></div>
      ) : logs.length === 0 ? (
        hasActiveFilters ? (
          <div className="empty-state">
            <strong>当前筛选条件下无记录</strong>
            <span>没有请求匹配当前筛选条件，请调整模型、时间范围或其他筛选。</span>
            <button className="btn empty-state-action" type="button" onClick={clearFilters}>
              清除筛选
            </button>
          </div>
        ) : (
          <div className="empty-state">
            <strong>暂无请求记录</strong>
            <span>将 Codex base_url 指向代理地址后，这里会实时出现路由记录。</span>
          </div>
        )
      ) : null}

      {!narrowViewport && (
        <div className={`log-table log-table-full ${showAllColumns ? "" : "is-essential"}`} hidden={logs.length === 0}>
          {/* layoutScroll: this is a scrollable ancestor of `layout` rows, so
              Motion has to be told to re-read its scroll offset — otherwise the
              FLIP measurements are off by scrollTop, and off again by whatever
              useLogTableScroll writes there. */}
          <MotionDiv
            ref={tableBodyRef}
            layoutScroll
            className="log-table-body"
            onScroll={handleLogScroll}
            aria-busy={isLoadingLogs || isLoadingMoreLogs}
          >
            <table className="log-table-grid">
              <colgroup>
                <col className="log-col-started" />
                <col className="log-col-status" />
                <col className="log-col-model-route" />
                {showAllColumns && <><col className="log-col-reasoning" /><col className="log-col-response-model" /></>}
                <col className="log-col-host" />
                {showAllColumns && <><col className="log-col-key" /><col className="log-col-endpoint" /><col className="log-col-type" /></>}
                <col className="log-col-token" />
                <col className="log-col-first-token" />
                <col className="log-col-duration" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">开始时间</th>
                  <th scope="col">状态</th>
                  <th scope="col">模型 / 通道</th>
                  {showAllColumns && <><th scope="col">思考</th><th scope="col">响应模型</th></>}
                  <th scope="col">上游 Host</th>
                  {showAllColumns && <><th scope="col">上游凭据</th><th scope="col">端点</th><th scope="col">类型 / 吞吐</th></>}
                  <th scope="col">Token</th>
                  <th scope="col">{showAllColumns ? "首响应" : "耗时 / 首响应"}</th>
                  <th scope="col">{showAllColumns ? "耗时" : "吞吐"}</th>
                </tr>
              </thead>
              <tbody>
                {/* `layout` is load-bearing here, not decorative. Animating a
                    <tr>'s height is inert — CSS table layout treats a row's
                    specified height as a *minimum*, so content height always
                    wins (measured: 34px natural, 34px at height:0, even with
                    overflow:hidden). That leaves transform-based FLIP as the only
                    way to smooth the displacement when a row enters or leaves.
                    It coexists with useLogTableScroll's scrollTop write because
                    the container carries `layoutScroll`, so Motion re-reads the
                    scroll offset instead of folding it into the FLIP delta.
                    Still no mode='popLayout': it sets `position: absolute
                    !important` on the exiting child, which drops a <tr> out of
                    table layout entirely and into the corner of the positioned
                    .log-table-body. axonhub gets away with it; a list that trims
                    one row per insert does not. */}
                {renderedLogs}
              </tbody>
            </table>
          </MotionDiv>
        </div>
      )}

      {/* Rendered conditionally rather than with `hidden`: the narrow-screen rule
          sets `display: grid`, which outranks the UA rule for [hidden]. */}
      {narrowViewport && logs.length > 0 && (
        <MotionDiv
          ref={mobileListRef}
          layoutScroll
          className="logs-mobile-list"
          aria-label="请求日志摘要"
          aria-busy={isLoadingLogs || isLoadingMoreLogs}
          onScroll={handleMobileLogScroll}
        >
          {/* Rows animate opacity + y only, matching the table: with no height
              animation anywhere, every layout position is final at commit, which
              is what lets useLogTableScroll compensate scroll synchronously
              instead of waiting out the spring. `layout` carries the
              displacement. */}
          {renderedLogs}
        </MotionDiv>
      )}

      {hasMoreLogs && (
        <div className="log-load-more">
          <button className="btn" onClick={onLoadMore} disabled={hasStaleLogs || isLoadingLogs || isLoadingMoreLogs}>
            {isLoadingMoreLogs ? "加载中..." : `加载更早日志 (${logs.length}/${totalLogCount})`}
          </button>
        </div>
      )}
    </>
  );
}
