import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ClaudeScene,
  HealthResponse,
  LogSearchRecoveryFilter,
  LogStatusKind,
  LogDrilldownFilter,
  PublicConfig,
  RequestLogPage,
  RequestResultCategory,
  RouteKind,
  StreamOutcome,
  StudioKeyActivityEvent,
  StudioLogEvent,
  StudioSnapshotEvent
} from "../../shared/types.js";
import {
  ALL_HOSTS_FILTER,
  appendLogPage,
  buildHostFilterOptions,
  DEFAULT_LOG_PAGE_LIMIT,
  emptyLogPage,
  fetchLogPage,
  mergeLiveLogPage,
  mergeSnapshotLogPage,
  replayLiveLogEvents
} from "../logs/log-utils.js";
import {
  isCurrentLogPageRequest,
  isCurrentLogRequest,
  isUnfilteredQuery,
  type LogPageQuery,
  logPageQueryKey,
  logQueryForView
} from "../logs/log-feed-query.js";
import {
  readLogFiltersFromHash,
  writeLogFiltersToHash,
  type LogFilterState
} from "../logs/log-filter-url.js";
import { errorSummary } from "../shared/api.js";

const STREAM_RECONNECTING_MESSAGE = "实时日志流暂时断开，浏览器正在重连。";

interface PendingLogLoad {
  controller: AbortController;
  generation: number;
  query: LogPageQuery;
  liveEvents: StudioLogEvent[];
  snapshot: RequestLogPage | null;
}

interface LogRequestError {
  message: string;
  queryKey: string;
  operation: "first-page" | "refresh" | "more";
}

export async function fetchPendingLogPage(
  pending: PendingLogLoad,
  isCurrent: () => boolean
): Promise<RequestLogPage> {
  const { query } = pending;
  let page: RequestLogPage;
  do {
    // Inserts share a SQLite sequence, but maintenance snapshots can remove
    // rows without an insert. Re-query their window rather than mixing totals.
    pending.snapshot = null;
    pending.liveEvents = [];
    page = await fetchLogPage({ ...query, offset: 0 }, pending.controller.signal);
  } while (pending.snapshot && isCurrent());
  return replayLiveLogEvents(
    page,
    pending.liveEvents,
    query.route,
    query.status,
    query.host,
    query.search,
    query.drilldown,
    query.responseModel,
    query.keyName,
    query.minDurationMs,
    query.maxDurationMs,
    query.outcome,
    query.endpoint,
    query.statusCode,
    query.errorSummary,
    query.minFirstTokenMs,
    query.maxFirstTokenMs,
    query.minPostFirstTokenMs,
    query.maxPostFirstTokenMs,
    query.minGenerationTps,
    query.maxGenerationTps,
    query.searchRecovery,
    query.scene,
    query.profileId,
    query.resultCategory
  );
}

export async function fetchMoreLogPage(
  pending: PendingLogLoad,
  baseline: RequestLogPage,
  isCurrent: () => boolean
): Promise<RequestLogPage> {
  const { query } = pending;
  const beforeSequence = baseline.next_before_sequence ?? undefined;
  const next = await fetchLogPage({ ...query, offset: baseline.logs.length, beforeSequence }, pending.controller.signal);
  if (pending.snapshot && isCurrent()) return fetchPendingLogPage(pending, isCurrent);
  // Live inserts may have cropped the displayed tail while this request was
  // pending. Start from its original window and grow it before replaying.
  const merged = replayLiveLogEvents({
    ...appendLogPage(baseline, next), limit: baseline.logs.length + query.limit
  }, pending.liveEvents, query.route, query.status, query.host, query.search, query.drilldown, query.responseModel, query.keyName, query.minDurationMs, query.maxDurationMs, query.outcome, query.endpoint, query.statusCode, query.errorSummary, query.minFirstTokenMs, query.maxFirstTokenMs, query.minPostFirstTokenMs, query.maxPostFirstTokenMs, query.minGenerationTps, query.maxGenerationTps, query.searchRecovery, query.scene, query.profileId, query.resultCategory);
  return { ...merged, limit: query.limit };
}

interface LogPresentationState {
  page: RequestLogPage;
  syncVersion: number;
  liveInsertIds: string[];
}

export function useLogFeed({
  enabled,
  logView,
  hasConfig,
  logPageLimit,
  applyRemoteConfig,
  onServerRecovered,
  setHealth,
  setCodexStatus
}: {
  enabled: boolean;
  /** Active log-backed page, or null on every other page. */
  logView: "logs" | "samples" | null;
  hasConfig: boolean;
  logPageLimit: number;
  applyRemoteConfig: (config: PublicConfig) => void;
  /** A page that answers proves the proxy is back, not just the log feed. */
  onServerRecovered: (healthRecovered?: boolean) => void;
  setHealth: React.Dispatch<React.SetStateAction<HealthResponse | null>>;
  setCodexStatus: (codex: HealthResponse["codex"]) => void;
}) {
  const filterLogs = logView !== null;
  const [logState, setLogState] = useState<LogPresentationState>(() => ({
    page: emptyLogPage(DEFAULT_LOG_PAGE_LIMIT),
    syncVersion: 0,
    liveInsertIds: []
  }));
  const [initialFilters] = useState<LogFilterState>(() =>
    typeof window === "undefined"
      ? { route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "" }
      : readLogFiltersFromHash(window.location.hash)
  );
  const [routeFilter, setRouteFilter] = useState<"all" | RouteKind>(initialFilters.route);
  const [statusFilter, setStatusFilter] = useState<"all" | LogStatusKind>(initialFilters.status);
  const [hostFilter, setHostFilter] = useState(initialFilters.host);
  const [searchFilter, setSearchFilter] = useState(initialFilters.search);
  const [responseModelFilter, setResponseModelFilter] = useState<string | null | undefined>(initialFilters.responseModel);
  const [keyNameFilter, setKeyNameFilter] = useState<string | null | undefined>(initialFilters.keyName);
  const [outcomeFilter, setOutcomeFilter] = useState<StreamOutcome | null | undefined>(initialFilters.outcome);
  const [resultCategoryFilter, setResultCategoryFilter] = useState<RequestResultCategory | null | undefined>(initialFilters.resultCategory);
  const [endpointFilter, setEndpointFilter] = useState<string | undefined>(initialFilters.endpoint);
  const [statusCodeFilter, setStatusCodeFilter] = useState<number | undefined>(initialFilters.statusCode);
  const [errorSummaryFilter, setErrorSummaryFilter] = useState<string | undefined>(initialFilters.errorSummary);
  const [minDurationMs, setMinDurationMs] = useState<number | undefined>(initialFilters.minDurationMs);
  const [maxDurationMs, setMaxDurationMs] = useState<number | undefined>(initialFilters.maxDurationMs);
  const [minFirstTokenMs, setMinFirstTokenMs] = useState<number | undefined>(initialFilters.minFirstTokenMs);
  const [maxFirstTokenMs, setMaxFirstTokenMs] = useState<number | undefined>(initialFilters.maxFirstTokenMs);
  const [minPostFirstTokenMs, setMinPostFirstTokenMs] = useState<number | undefined>(initialFilters.minPostFirstTokenMs);
  const [maxPostFirstTokenMs, setMaxPostFirstTokenMs] = useState<number | undefined>(initialFilters.maxPostFirstTokenMs);
  const [minGenerationTps, setMinGenerationTps] = useState<number | undefined>(initialFilters.minGenerationTps);
  const [maxGenerationTps, setMaxGenerationTps] = useState<number | undefined>(initialFilters.maxGenerationTps);
  const [searchRecoveryFilter, setSearchRecoveryFilter] = useState<LogSearchRecoveryFilter | undefined>(initialFilters.searchRecovery);
  const [sceneFilter, setSceneFilter] = useState<ClaudeScene | undefined>(initialFilters.scene);
  const [profileIdFilter, setProfileIdFilter] = useState<string | null | undefined>(initialFilters.profileId);
  const [drilldown, setDrilldown] = useState<LogDrilldownFilter | undefined>(initialFilters.drilldown);
  const [requestError, setRequestError] = useState<LogRequestError | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [polling, setPolling] = useState(false);
  const [keyActivity, setKeyActivity] = useState<StudioKeyActivityEvent[]>([]);
  const [reloadToken, setReloadToken] = useState(0);
  const [livePaused, setLivePausedState] = useState(false);
  const [pausedLiveCount, setPausedLiveCount] = useState(0);
  const livePausedRef = useRef(false);
  const [isLoadingLogs, setIsLoadingLogs] = useState(false);
  const [isLoadingMoreLogs, setIsLoadingMoreLogs] = useState(false);
  const isLoadingLogsRef = useRef(false);
  const isLoadingMoreLogsRef = useRef(false);
  const generationRef = useRef(0);
  const loadMoreRequestIdRef = useRef(0);
  const pendingLogLoadRef = useRef<PendingLogLoad | null>(null);
  const pendingMoreLoadRef = useRef<PendingLogLoad | null>(null);
  const pendingRefreshRef = useRef<PendingLogLoad | null>(null);
  const lastRequestedQueryRef = useRef<LogPageQuery | null>(null);
  const appliedQueryRef = useRef<LogPageQuery>({
    route: initialFilters.route,
    status: initialFilters.status,
    host: initialFilters.host,
    search: initialFilters.search,
    responseModel: initialFilters.responseModel,
    keyName: initialFilters.keyName,
    outcome: initialFilters.outcome,
    resultCategory: initialFilters.resultCategory,
    endpoint: initialFilters.endpoint,
    statusCode: initialFilters.statusCode,
    errorSummary: initialFilters.errorSummary,
    minDurationMs: initialFilters.minDurationMs,
    maxDurationMs: initialFilters.maxDurationMs,
    minFirstTokenMs: initialFilters.minFirstTokenMs,
    maxFirstTokenMs: initialFilters.maxFirstTokenMs,
    minPostFirstTokenMs: initialFilters.minPostFirstTokenMs,
    maxPostFirstTokenMs: initialFilters.maxPostFirstTokenMs,
    minGenerationTps: initialFilters.minGenerationTps,
    maxGenerationTps: initialFilters.maxGenerationTps,
    searchRecovery: initialFilters.searchRecovery,
    scene: initialFilters.scene,
    profileId: initialFilters.profileId,
    drilldown: initialFilters.drilldown,
    limit: DEFAULT_LOG_PAGE_LIMIT
  });
  const [pageQueryKey, setPageQueryKey] = useState(() => logPageQueryKey(appliedQueryRef.current));
  // Filters are only meaningful on the log-backed pages; mirror them into the
  // hash there so a refresh or shared link restores the same investigation.
  // `logView` is a dependency because switching logs <-> samples replaces the
  // hash with the bare page path, which would otherwise drop the query.
  useEffect(() => {
    if (logView === null) return;
    writeLogFiltersToHash({ route: routeFilter, status: statusFilter, host: hostFilter, search: searchFilter, responseModel: responseModelFilter, keyName: keyNameFilter, outcome: outcomeFilter, resultCategory: resultCategoryFilter, endpoint: endpointFilter, statusCode: statusCodeFilter, errorSummary: errorSummaryFilter, minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecovery: searchRecoveryFilter, scene: sceneFilter, profileId: profileIdFilter, drilldown });
  }, [logView, routeFilter, statusFilter, hostFilter, searchFilter, responseModelFilter, keyNameFilter, outcomeFilter, resultCategoryFilter, endpointFilter, statusCodeFilter, errorSummaryFilter, minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecoveryFilter, sceneFilter, profileIdFilter, drilldown]);
  const requestedQuery = logQueryForView({
    route: routeFilter, status: statusFilter, host: hostFilter, search: searchFilter, responseModel: responseModelFilter, keyName: keyNameFilter, outcome: outcomeFilter, resultCategory: resultCategoryFilter, endpoint: endpointFilter, statusCode: statusCodeFilter, errorSummary: errorSummaryFilter, minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecovery: searchRecoveryFilter, scene: sceneFilter, profileId: profileIdFilter, drilldown, limit: logPageLimit
  }, filterLogs);
  const hasStaleLogs = (requestError !== null && requestError.operation !== "more") || pageQueryKey !== logPageQueryKey(requestedQuery);

  const logPage = logState.page;
  const browsingHistory = filterLogs && logPage.logs.length > logPage.limit;
  const browsingHistoryRef = useRef(browsingHistory);
  useLayoutEffect(() => { browsingHistoryRef.current = browsingHistory; }, [browsingHistory]);

  const hostOptions = useMemo(
    () => buildHostFilterOptions(logPage.host_counts, hostFilter),
    [logPage.host_counts, hostFilter]
  );

  useEffect(() => {
    if (!enabled || !hasConfig) {
      lastRequestedQueryRef.current = null;
      isLoadingLogsRef.current = false;
      pendingLogLoadRef.current = null;
      pendingMoreLoadRef.current = null;
      setIsLoadingLogs(false);
      isLoadingMoreLogsRef.current = false;
      setIsLoadingMoreLogs(false);
      return;
    }

    const generation = generationRef.current + 1;
    generationRef.current = generation;
    loadMoreRequestIdRef.current += 1;
    pendingMoreLoadRef.current?.controller.abort();
    pendingMoreLoadRef.current = null;
    isLoadingMoreLogsRef.current = false;
    setIsLoadingMoreLogs(false);
    const query: LogPageQuery = {
      route: requestedQuery.route,
      status: requestedQuery.status,
      host: requestedQuery.host,
      search: requestedQuery.search,
      responseModel: requestedQuery.responseModel,
      keyName: requestedQuery.keyName,
      outcome: requestedQuery.outcome,
      resultCategory: requestedQuery.resultCategory,
      endpoint: requestedQuery.endpoint,
      statusCode: requestedQuery.statusCode,
      errorSummary: requestedQuery.errorSummary,
      minDurationMs: requestedQuery.minDurationMs,
      maxDurationMs: requestedQuery.maxDurationMs,
      minFirstTokenMs: requestedQuery.minFirstTokenMs,
      maxFirstTokenMs: requestedQuery.maxFirstTokenMs,
      minPostFirstTokenMs: requestedQuery.minPostFirstTokenMs,
      maxPostFirstTokenMs: requestedQuery.maxPostFirstTokenMs,
      minGenerationTps: requestedQuery.minGenerationTps,
      maxGenerationTps: requestedQuery.maxGenerationTps,
      searchRecovery: requestedQuery.searchRecovery,
      scene: requestedQuery.scene,
      profileId: requestedQuery.profileId,
      drilldown: requestedQuery.drilldown,
      limit: logPageLimit
    };
    isLoadingLogsRef.current = true;
    const pendingLoad: PendingLogLoad = {
      controller: new AbortController(),
      generation,
      query,
      liveEvents: [],
      snapshot: null
    };
    pendingLogLoadRef.current = pendingLoad;
    const isCurrent = () => !pendingLoad.controller.signal.aborted &&
      isCurrentLogRequest(generation, generationRef.current);

    async function loadLogs() {
      setIsLoadingLogs(true);

      try {
        const nextPage = await fetchPendingLogPage(pendingLoad,
          isCurrent);

        if (isCurrent()) {
          pendingLogLoadRef.current = null;
          appliedQueryRef.current = query;
          setLogState((previous) => ({
            page: nextPage,
            syncVersion: previous.syncVersion + 1,
            liveInsertIds: []
          }));
          setPageQueryKey(logPageQueryKey(query));
          setRequestError(null);
        }
      } catch (error) {
        if (isCurrent()) {
          pendingLogLoadRef.current = null;
          setRequestError({ message: errorSummary(error), queryKey: logPageQueryKey(query), operation: "first-page" });
        }
      } finally {
        if (isCurrent()) {
          isLoadingLogsRef.current = false;
          setIsLoadingLogs(false);
        }
      }
    }

    const previousQuery = lastRequestedQueryRef.current;
    lastRequestedQueryRef.current = query;
    // Only typing waits; explicit filters, retries and clearing remain instant.
    const debounce = query.search !== "" && previousQuery && previousQuery.search !== query.search &&
      logPageQueryKey({ ...previousQuery, search: "" }) === logPageQueryKey({ ...query, search: "" });
    setIsLoadingLogs(true);
    const timer = debounce ? window.setTimeout(() => void loadLogs(), 250) : null;
    if (timer === null) void loadLogs();

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      pendingLoad.controller.abort();
      pendingMoreLoadRef.current?.controller.abort();
      pendingRefreshRef.current?.controller.abort();
      pendingRefreshRef.current = null;
    };
  }, [requestedQuery.route, requestedQuery.status, requestedQuery.host, requestedQuery.search, requestedQuery.responseModel, requestedQuery.keyName, requestedQuery.outcome, requestedQuery.resultCategory, requestedQuery.endpoint, requestedQuery.statusCode, requestedQuery.errorSummary, requestedQuery.minDurationMs, requestedQuery.maxDurationMs, requestedQuery.minFirstTokenMs, requestedQuery.maxFirstTokenMs, requestedQuery.minPostFirstTokenMs, requestedQuery.maxPostFirstTokenMs, requestedQuery.minGenerationTps, requestedQuery.maxGenerationTps, requestedQuery.searchRecovery, requestedQuery.scene, requestedQuery.profileId, requestedQuery.drilldown, enabled, hasConfig, logPageLimit, reloadToken]);

  useEffect(() => {
    setKeyActivity([]);
    if (!enabled) {
      return;
    }

    let closed = false;
    let refreshRequestId = 0;

    async function refreshAppliedLogPage(isStillRelevant: () => boolean): Promise<boolean> {
      if (livePausedRef.current) return false;
      // In-flight loads already replay maintenance invalidations. Do not launch
      // a second owner that can replace their newer query or release its flags.
      if (pendingLogLoadRef.current || pendingRefreshRef.current) return false;
      const generation = generationRef.current;
      const query = appliedQueryRef.current;
      const requestId = refreshRequestId + 1;
      refreshRequestId = requestId;
      const pendingLoad: PendingLogLoad = { controller: new AbortController(), generation, query, liveEvents: [], snapshot: null };
      pendingRefreshRef.current = pendingLoad;
      loadMoreRequestIdRef.current += 1;
      pendingMoreLoadRef.current?.controller.abort();
      pendingMoreLoadRef.current = null;
      isLoadingMoreLogsRef.current = false;
      setIsLoadingMoreLogs(false);
      isLoadingLogsRef.current = true;
      setIsLoadingLogs(true);
      const isCurrent = () => !closed && !pendingLoad.controller.signal.aborted && isStillRelevant() && isCurrentLogPageRequest(
        generation, generationRef.current, query, appliedQueryRef.current, requestId, refreshRequestId
      );
      try {
        // ponytail: recovery starts from one bounded first page. Preserving a
        // paged scroll position would require refreshing its contiguous range;
        // merging disconnected windows could silently skip missed records.
        const nextPage = await fetchPendingLogPage(pendingLoad, isCurrent);
        if (isCurrent()) {
          // A matching query does not make an old offset valid for a new window.
          loadMoreRequestIdRef.current += 1;
          pendingMoreLoadRef.current = null;
          isLoadingMoreLogsRef.current = false;
          setIsLoadingMoreLogs(false);
          setLogState((previous) => ({
            page: nextPage,
            syncVersion: previous.syncVersion + 1,
            liveInsertIds: []
          }));
          setRequestError((previous) => previous?.queryKey === logPageQueryKey(query) ? null : previous);
          setStreamError(null);
          onServerRecovered();
          return true;
        }
      } catch (error) {
        if (isCurrent()) {
          setRequestError((previous) => previous?.operation === "first-page" ? previous : {
            message: errorSummary(error), queryKey: logPageQueryKey(query), operation: "refresh"
          });
        }
      } finally {
        if (pendingRefreshRef.current === pendingLoad) {
          pendingRefreshRef.current = null;
          if (!closed && generation === generationRef.current && !pendingLogLoadRef.current) {
            isLoadingLogsRef.current = false;
            setIsLoadingLogs(false);
          }
        }
      }
      return false;
    }

    function pollLatestPage(isRelevant: () => boolean) {
      if (livePausedRef.current) return false;
      // A timer must not take ownership from a pending or expanded history page.
      if (pendingMoreLoadRef.current || browsingHistoryRef.current) return false;
      return refreshAppliedLogPage(isRelevant);
    }

    const noEventSource = typeof window.EventSource !== "function";
    setPolling(noEventSource);
    if (noEventSource) {
      setStreamError("当前浏览器不支持 SSE，已回退为轮询刷新。");
      const interval = window.setInterval(() => {
        void pollLatestPage(() => true);
      }, 2500);

      return () => {
        closed = true;
        pendingRefreshRef.current?.controller.abort();
        pendingRefreshRef.current = null;
        window.clearInterval(interval);
      };
    }

    const stream = new EventSource("/api/events");
    let streamInterrupted = false;
    let pollingFallbackActive = false;

    async function pollWhileStreamInterrupted() {
      if (!streamInterrupted || closed) {
        return;
      }

      if (await pollLatestPage(() => streamInterrupted)) {
        pollingFallbackActive = true;
      }
    }

    const recoveryPollTimer = window.setInterval(() => {
      void pollWhileStreamInterrupted();
    }, 2500);

    function markStreamConnected() {
      const wasInterrupted = streamInterrupted;
      streamInterrupted = false;
      pollingFallbackActive = false;
      setPolling(false);
      setStreamError(null);
      // A reconnect snapshot may not overlap the loaded window. Re-query even
      // unfiltered pages so subsequent offsets start from a contiguous page.
      if (wasInterrupted) {
        // The interrupted poll can no longer commit; hand its slot to recovery.
        pendingRefreshRef.current?.controller.abort();
        pendingRefreshRef.current = null;
        void refreshAppliedLogPage(() => !streamInterrupted);
      }
    }

    const handleOpen = () => {
      markStreamConnected();
    };
    const handleSnapshot = (event: MessageEvent<string>) => {
      try {
        const snapshot = JSON.parse(event.data) as StudioSnapshotEvent;
        setKeyActivity((previous) => previous.filter((entry) => entry.config_revision === snapshot.config.revision));
        applyRemoteConfig(snapshot.config);
        setHealth(snapshot.health);
        onServerRecovered(true);
        if (livePausedRef.current) {
          markStreamConnected();
          return;
        }
        for (const pendingLoad of [pendingLogLoadRef.current, pendingRefreshRef.current, pendingMoreLoadRef.current]) {
          if (pendingLoad?.generation === generationRef.current) {
            pendingLoad.snapshot = snapshot.log_page;
          }
        }
        if (snapshot.logs_invalidated) {
          loadMoreRequestIdRef.current += 1;
          pendingMoreLoadRef.current?.controller.abort();
          pendingMoreLoadRef.current = null;
          isLoadingMoreLogsRef.current = false;
          setIsLoadingMoreLogs(false);
          void refreshAppliedLogPage(() => true);
        } else if (isUnfilteredQuery(appliedQueryRef.current)) {
          setLogState((previous) => ({
            page: mergeSnapshotLogPage(previous.page, snapshot.log_page),
            syncVersion: previous.syncVersion + 1,
            liveInsertIds: []
          }));
        }
        markStreamConnected();
      } catch (error) {
        setStreamError(errorSummary(error));
      }
    };
    const handleLog = (event: MessageEvent<string>) => {
      try {
        const payload = JSON.parse(event.data) as StudioLogEvent;
        if (payload.codex_status) setCodexStatus(payload.codex_status);
        if (livePausedRef.current) {
          if ((payload.operation ?? "insert") === "insert") {
            setPausedLiveCount((count) => count + 1);
          }
          markStreamConnected();
          return;
        }
        for (const pendingLoad of [pendingLogLoadRef.current, pendingRefreshRef.current, pendingMoreLoadRef.current]) {
          if (pendingLoad?.generation === generationRef.current) {
            pendingLoad.liveEvents.push(payload);
          }
        }
        const appliedQuery = appliedQueryRef.current;
        setLogState((previous) => {
          const operation = payload.operation ?? "insert";
          const nextPage = mergeLiveLogPage(
            previous.page,
            payload.entry,
            appliedQuery.route,
            appliedQuery.status,
            appliedQuery.host,
            appliedQuery.search,
            operation,
            appliedQuery.drilldown,
            appliedQuery.responseModel,
            appliedQuery.keyName,
            appliedQuery.minDurationMs,
            appliedQuery.maxDurationMs,
            appliedQuery.outcome,
            appliedQuery.endpoint,
            appliedQuery.statusCode,
            appliedQuery.errorSummary,
            appliedQuery.minFirstTokenMs,
            appliedQuery.maxFirstTokenMs,
            appliedQuery.minPostFirstTokenMs,
            appliedQuery.maxPostFirstTokenMs,
            appliedQuery.minGenerationTps,
            appliedQuery.maxGenerationTps,
            appliedQuery.searchRecovery,
            appliedQuery.scene,
            appliedQuery.profileId,
            appliedQuery.resultCategory
          );
          const existing = previous.page.logs.some(
            (entry) => entry.request_id === payload.entry.request_id
          );
          const nextIds = new Set(nextPage.logs.map((entry) => entry.request_id));
          const retainedLiveIds = previous.liveInsertIds.filter(
            (requestId) => requestId !== payload.entry.request_id && nextIds.has(requestId)
          );
          const isVisibleNewInsert = (
            operation === "insert" &&
            !existing &&
            nextIds.has(payload.entry.request_id)
          );

          return {
            page: nextPage,
            syncVersion: previous.syncVersion,
            liveInsertIds: isVisibleNewInsert
              ? [payload.entry.request_id, ...retainedLiveIds].slice(
                  0,
                  Math.max(nextPage.limit, nextPage.logs.length)
                )
              : retainedLiveIds
          };
        });
        markStreamConnected();
      } catch (error) {
        setStreamError(errorSummary(error));
      }
    };
    const handleKeyActivity = (event: MessageEvent<string>) => {
      try {
        const activity = JSON.parse(event.data) as StudioKeyActivityEvent;
        setKeyActivity((previous) => [activity, ...previous.filter((entry) =>
          entry.scope !== activity.scope || entry.profile_id !== activity.profile_id)]);
      } catch (error) {
        setStreamError(errorSummary(error));
      }
    };
    const handleError = () => {
      setKeyActivity([]);
      streamInterrupted = true;
      setPolling(true);
      if (!pollingFallbackActive) {
        setStreamError(STREAM_RECONNECTING_MESSAGE);
      }
      void pollWhileStreamInterrupted();
    };

    stream.addEventListener("open", handleOpen);
    stream.addEventListener("snapshot", handleSnapshot as EventListener);
    stream.addEventListener("log", handleLog as EventListener);
    stream.addEventListener("key_activity", handleKeyActivity as EventListener);
    stream.addEventListener("error", handleError as EventListener);

    return () => {
      closed = true;
      pendingRefreshRef.current?.controller.abort();
      pendingRefreshRef.current = null;
      window.clearInterval(recoveryPollTimer);
      stream.removeEventListener("open", handleOpen);
      stream.removeEventListener("snapshot", handleSnapshot as EventListener);
      stream.removeEventListener("log", handleLog as EventListener);
      stream.removeEventListener("key_activity", handleKeyActivity as EventListener);
      stream.removeEventListener("error", handleError as EventListener);
      stream.close();
    };
  }, [
    enabled,
    applyRemoteConfig,
    onServerRecovered,
    setHealth,
    setCodexStatus
  ]);

  function retryLogs() {
    if (!isLoadingLogsRef.current) setReloadToken((previous) => previous + 1);
  }

  function setLivePaused(paused: boolean) {
    if (livePausedRef.current === paused) return;
    livePausedRef.current = paused;
    setLivePausedState(paused);
    if (!paused) {
      setPausedLiveCount(0);
      setReloadToken((previous) => previous + 1);
    }
  }

  function toggleLivePaused() {
    setLivePaused(!livePausedRef.current);
  }

  function applyLogView(filters: LogFilterState) {
    setRouteFilter(filters.route);
    setStatusFilter(filters.status);
    setHostFilter(filters.host);
    setSearchFilter(filters.search);
    setResponseModelFilter(filters.responseModel);
    setKeyNameFilter(filters.keyName);
    setOutcomeFilter(filters.outcome);
    setResultCategoryFilter(filters.resultCategory);
    setEndpointFilter(filters.endpoint);
    setStatusCodeFilter(filters.statusCode);
    setErrorSummaryFilter(filters.errorSummary);
    setMinDurationMs(filters.minDurationMs);
    setMaxDurationMs(filters.maxDurationMs);
    setMinFirstTokenMs(filters.minFirstTokenMs);
    setMaxFirstTokenMs(filters.maxFirstTokenMs);
    setMinPostFirstTokenMs(filters.minPostFirstTokenMs);
    setMaxPostFirstTokenMs(filters.maxPostFirstTokenMs);
    setMinGenerationTps(filters.minGenerationTps);
    setMaxGenerationTps(filters.maxGenerationTps);
    setSearchRecoveryFilter(filters.searchRecovery);
    setSceneFilter(filters.scene);
    setProfileIdFilter(filters.profileId);
    setDrilldown(filters.drilldown);
  }

  async function loadMoreLogs() {
    if (hasStaleLogs || isLoadingLogsRef.current || isLoadingMoreLogsRef.current || !logPage.has_more) {
      return;
    }

    isLoadingMoreLogsRef.current = true;
    setIsLoadingMoreLogs(true);
    const generation = generationRef.current;
    const requestId = loadMoreRequestIdRef.current + 1;
    loadMoreRequestIdRef.current = requestId;
    const query = appliedQueryRef.current;
    const pending: PendingLogLoad = { controller: new AbortController(), generation, query, liveEvents: [], snapshot: null };
    pendingMoreLoadRef.current = pending;
    const isCurrent = () => !pending.controller.signal.aborted && isCurrentLogPageRequest(generation, generationRef.current,
      query, appliedQueryRef.current, requestId, loadMoreRequestIdRef.current);

    try {
      const nextPage = await fetchMoreLogPage(pending, logPage, isCurrent);
      if (isCurrent()) {
        setLogState((previous) => ({
          ...previous,
          page: nextPage
        }));
        setRequestError((previous) => previous?.operation === "more" && previous.queryKey === logPageQueryKey(query) ? null : previous);
      }
    } catch (error) {
      if (isCurrent()) {
        setRequestError((previous) => previous?.operation === "first-page" ? previous : {
          message: errorSummary(error), queryKey: logPageQueryKey(query), operation: "more"
        });
      }
    } finally {
      if (pendingMoreLoadRef.current === pending) pendingMoreLoadRef.current = null;
      if (isCurrent()) {
        isLoadingMoreLogsRef.current = false;
        setIsLoadingMoreLogs(false);
      }
    }
  }

  return {
    keyActivity,
    logPage,
    // Never present the previous filtered window as a global fact while the
    // unfiltered query is loading or has failed. Reuse the same feed owner.
    globalLogPage: logState.syncVersion > 0 && isUnfilteredQuery(appliedQueryRef.current) ? logPage : null,
    globalLogError: (requestError?.queryKey === logPageQueryKey(logQueryForView(requestedQuery, false))
      ? requestError.message : null) ?? streamError,
    logSyncVersion: logState.syncVersion,
    liveInsertIds: logState.liveInsertIds,
    pageQueryKey,
    routeFilter,
    setRouteFilter,
    statusFilter,
    setStatusFilter,
    hostFilter,
    setHostFilter,
    searchFilter,
    setSearchFilter,
    responseModelFilter,
    setResponseModelFilter,
    keyNameFilter,
    setKeyNameFilter,
    outcomeFilter,
    setOutcomeFilter,
    resultCategoryFilter,
    setResultCategoryFilter,
    endpointFilter,
    setEndpointFilter,
    statusCodeFilter,
    setStatusCodeFilter,
    errorSummaryFilter,
    setErrorSummaryFilter,
    minDurationMs,
    setMinDurationMs,
    maxDurationMs,
    setMaxDurationMs,
    minFirstTokenMs,
    setMinFirstTokenMs,
    maxFirstTokenMs,
    setMaxFirstTokenMs,
    minPostFirstTokenMs,
    setMinPostFirstTokenMs,
    maxPostFirstTokenMs,
    setMaxPostFirstTokenMs,
    minGenerationTps,
    setMinGenerationTps,
    maxGenerationTps,
    setMaxGenerationTps,
    searchRecoveryFilter,
    setSearchRecoveryFilter,
    sceneFilter,
    setSceneFilter,
    profileIdFilter,
    setProfileIdFilter,
    drilldown,
    setDrilldown,
    hostOptions,
    modelCounts: logPage.model_counts ?? [],
    logError: requestError?.message ?? streamError,
    hasStaleLogs,
    historyPollingPaused: polling && browsingHistory,
    livePaused,
    pausedLiveCount,
    toggleLivePaused,
    applyLogView,
    retryLogs,
    isLoadingLogs,
    isLoadingMoreLogs,
    loadMoreLogs
  };
}
