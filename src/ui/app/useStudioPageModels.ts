import { useMemo, useSyncExternalStore } from "react";
import type { PageMode, StudioPage } from "../app-types.js";
import type { ConfigTab } from "../config/types.js";
import {
  isFormDirty,
  renderLinkedModel
} from "../config/config-form-state.js";
import { useConfigActions } from "../hooks/useConfigActions.js";
import { useHealthRefresh } from "../hooks/useHealthRefresh.js";
import { useLogFeed } from "../hooks/useLogFeed.js";
import { useStudioBootstrap } from "../hooks/useStudioBootstrap.js";
import { ALL_HOSTS_FILTER, DEFAULT_LOG_PAGE_LIMIT } from "../logs/log-utils.js";
import { writeOpenLogIdToHash } from "../logs/log-filter-url.js";
import { previewInputFromLog } from "../routes/route-preview-from-log.js";
import type { LogSampleGroupTarget } from "../logs/LogSampleGroups.js";
import { useStaggeredLogs } from "../logs/useStaggeredLogs.js";
import type { HealthResponse, RequestLogEntry, RouteKind } from "../../shared/types.js";
import type { ProfileDeleteDialogHostProps } from "./ProfileDeleteDialogHost.js";
import type { StudioPageOutletProps } from "./StudioPageOutlet.js";

export function useStudioPageModels({
  currentPage,
  configTab,
  healthMode,
  pageMode,
  onConfigTabChange
}: {
  currentPage: StudioPage;
  configTab: ConfigTab;
  healthMode: boolean;
  pageMode: PageMode;
  onConfigTabChange: (tab: ConfigTab) => void;
}): {
  pageOutlet: StudioPageOutletProps;
  profileDeleteDialog: ProfileDeleteDialogHostProps | null;
  sidebarHealth: HealthResponse | null;
  hasPendingChanges: boolean;
} {
  const {
    config,
    setConfig,
    health,
    setHealth,
    healthRevision,
    setCodexStatus,
    setClientIdentity,
    applyHealthRefreshResult,
    pageErrorRevision,
    form,
    setForm,
    discardDraft,
    draftRevision,
    formRevision,
    formBaseline,
    applyRemoteConfig,
    applyWrittenConfig,
    applyProfileConfig,
    commitConfig,
    trackDraftWrite,
    notifyServerRecovered,
    pageError,
    retryBootstrap,
    bootstrapFailed
  } = useStudioBootstrap(pageMode);
  const hasConfig = config !== null;
  const logPageLimit = config?.logging.keep_recent ?? DEFAULT_LOG_PAGE_LIMIT;
  const logFeed = useLogFeed({
    enabled: !healthMode,
    logView: currentPage === "logs" || currentPage === "samples" ? currentPage : null,
    hasConfig,
    logPageLimit,
    applyRemoteConfig,
    onServerRecovered: notifyServerRecovered,
    setHealth,
    setCodexStatus
  });
  const healthRefresh = useHealthRefresh({
    enabled: healthMode,
    health,
    healthRevision,
    pageErrorRevision,
    setHealth,
    applyHealthRefreshResult
  });
  const logs = logFeed.logPage.logs;
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisibility,
    readServerVisibility
  );
  const staggeredLogs = useStaggeredLogs(
    logs,
    logFeed.pageQueryKey,
    logFeed.logSyncVersion,
    logFeed.liveInsertIds,
    currentPage === "logs" && !healthMode && documentVisible
  );
  const displayedLogs = staggeredLogs.logs;
  const globalLogs = logFeed.globalLogPage;
  const latestLog = globalLogs?.logs[0] ?? null;
  const linkedCompactModel = renderLinkedModel(form.primaryModelOverride, form.modelTemplate);
  const configActions = useConfigActions({
    config,
    form,
    discardDraft,
    linkedCompactModel,
    draftRevision,
    formRevision,
    commitConfig,
    trackDraftWrite,
    formBaseline,
    applyWrittenConfig,
    applyProfileConfig,
    setConfig,
    setForm,
    refreshHealthAfterWrite: healthRefresh.refreshHealthAfterWrite
  });
  const displayedPageError = [pageError, configActions.exportError].filter(Boolean).join("; ") || null;
  const effectiveCompactModel =
    form.modelMode === "linked" ? linkedCompactModel : form.modelOverride || "手动模型";
  const previewRoute = configActions.preview?.route ?? null;
  const hasPendingChanges = useMemo(() => {
    return config ? isFormDirty(config, form) : false;
  }, [config, form]);
  // The routes page describes what the proxy is doing right now, so it reads the
  // saved config rather than the draft. Feeding it the form mixed unsaved model
  // names with the saved hosts beside them and presented the result as the live
  // rules; `hasPendingChanges` is passed through so the page can say so.
  const savedCompactModel = useMemo(() => {
    if (!config) {
      return effectiveCompactModel;
    }
    return config.compact.model_mode === "linked"
      ? renderLinkedModel(config.primary.model_override ?? "", config.compact.model_template)
      : config.compact.model_override || "手动模型";
  }, [config, effectiveCompactModel]);
  const profileOptions = useMemo(() => {
    const options: Array<{ value: string; label: string; meta?: string }> = [];
    for (const scope of ["codex", "claude"] as const) {
      const meta = scope === "codex" ? "Codex" : "Claude";
      for (const profile of config?.profile_scopes?.[scope]?.profiles ?? []) {
        options.push({ value: profile.id, label: profile.name, meta });
      }
    }
    return options;
  }, [config?.profile_scopes]);

  const resetLogFilters = () => {
    logFeed.setRouteFilter("all");
    logFeed.setStatusFilter("all");
    logFeed.setHostFilter(ALL_HOSTS_FILTER);
    logFeed.setSearchFilter("");
    logFeed.setResponseModelFilter(undefined);
    logFeed.setKeyNameFilter(undefined);
    logFeed.setProfileIdFilter(undefined);
    logFeed.setOutcomeFilter(undefined);
    logFeed.setResultCategoryFilter(undefined);
    logFeed.setEndpointFilter(undefined);
    logFeed.setStatusCodeFilter(undefined);
    logFeed.setErrorSummaryFilter(undefined);
    logFeed.setMinDurationMs(undefined);
    logFeed.setMaxDurationMs(undefined);
    logFeed.setMinFirstTokenMs(undefined);
    logFeed.setMaxFirstTokenMs(undefined);
    logFeed.setMinPostFirstTokenMs(undefined);
    logFeed.setMaxPostFirstTokenMs(undefined);
    logFeed.setMinGenerationTps(undefined);
    logFeed.setMaxGenerationTps(undefined);
    logFeed.setSearchRecoveryFilter(undefined);
    logFeed.setSceneFilter(undefined);
    logFeed.setDrilldown(undefined);
  };

  return {
    pageOutlet: {
      currentPage,
      historyPollingPaused: logFeed.historyPollingPaused,
      healthMode,
      pageError: displayedPageError,
      profileOptions,
      onRetry: pageError || !configActions.exportError ? retryBootstrap : () => { void configActions.retryExport(); },
      onLogDrilldown: ({ host, search, keyName, outcome, resultCategory, endpoint, statusCode, errorSummary, minDurationMs, maxDurationMs, minFirstTokenMs, maxFirstTokenMs, minPostFirstTokenMs, maxPostFirstTokenMs, minGenerationTps, maxGenerationTps, searchRecovery, scene, route, profile_id, status, ...filter }) => {
        logFeed.setRouteFilter(route ?? "all");
        logFeed.setStatusFilter(status ?? "all");
        logFeed.setHostFilter(host ?? ALL_HOSTS_FILTER);
        logFeed.setSearchFilter(search ?? "");
        logFeed.setResponseModelFilter(undefined);
        logFeed.setKeyNameFilter(keyName);
        logFeed.setProfileIdFilter(profile_id);
        logFeed.setOutcomeFilter(outcome);
        logFeed.setResultCategoryFilter(resultCategory);
        logFeed.setEndpointFilter(endpoint);
        logFeed.setStatusCodeFilter(statusCode);
        logFeed.setErrorSummaryFilter(errorSummary);
        logFeed.setMinDurationMs(minDurationMs);
        logFeed.setMaxDurationMs(maxDurationMs);
        logFeed.setMinFirstTokenMs(minFirstTokenMs);
        logFeed.setMaxFirstTokenMs(maxFirstTokenMs);
        logFeed.setMinPostFirstTokenMs(minPostFirstTokenMs);
        logFeed.setMaxPostFirstTokenMs(maxPostFirstTokenMs);
        logFeed.setMinGenerationTps(minGenerationTps);
        logFeed.setMaxGenerationTps(maxGenerationTps);
        logFeed.setSearchRecoveryFilter(searchRecovery);
        logFeed.setSceneFilter(scene);
        logFeed.setDrilldown(filter);
      },
      onLogErrorFilter: () => {
        resetLogFilters();
        logFeed.setStatusFilter("error");
      },
      onLogRouteFilter: (route: RouteKind) => {
        resetLogFilters();
        logFeed.setRouteFilter(route);
      },
      onLogSearch: (search: string) => {
        resetLogFilters();
        logFeed.setSearchFilter(search);
      },
      onLogOpen: (requestId: string) => {
        resetLogFilters();
        writeOpenLogIdToHash(requestId);
      },
      onLogPreview: (entry: RequestLogEntry) => {
        const input = previewInputFromLog(entry);
        configActions.clearPreview();
        configActions.setPreviewMethod(input.method);
        configActions.setPreviewPath(input.path);
        configActions.setPreviewBody(input.body);
        configActions.setPreviewHeaders(input.headers);
      },
      onLogSampleFilter: (target: LogSampleGroupTarget) => {
        resetLogFilters();
        switch (target.kind) {
          case "endpoint":
            logFeed.setEndpointFilter(target.endpoint);
            break;
          case "statusCode":
            logFeed.setStatusCodeFilter(target.statusCode);
            break;
          case "outcome":
            logFeed.setOutcomeFilter(target.outcome);
            break;
          case "errorSummary":
            logFeed.setErrorSummaryFilter(target.errorSummary);
            break;
          case "scene":
            logFeed.setSceneFilter(target.scene);
            break;
          case "searchRecovery":
            logFeed.setSearchRecoveryFilter(target.searchRecovery);
            break;
          case "model":
            logFeed.setSearchFilter(target.model);
            break;
          case "profile":
            logFeed.setProfileIdFilter(target.profile_id);
            break;
          case "credential":
            logFeed.setKeyNameFilter(target.credential);
            break;
          case "identity":
            logFeed.setRouteFilter(target.route);
            logFeed.setHostFilter(target.host);
            logFeed.setSearchFilter(target.model ?? "");
            logFeed.setProfileIdFilter(target.profile_id);
            break;
        }
      },
      onSearchRecoveryLogs: () => {
        resetLogFilters();
        logFeed.setSearchRecoveryFilter("any");
      },
      // An export error does not change whether the loaded data is stale.
      hasStaleData: hasConfig && bootstrapFailed,
      healthPage: {
        health,
        error: pageError,
        isRefreshing: healthRefresh.isRefreshingHealth,
        autoRefreshPaused: healthRefresh.autoRefreshPaused,
        onToggleAutoRefresh: healthRefresh.toggleAutoRefresh,
        onRefresh: healthRefresh.refreshHealth
      },
      dashboardPage: {
        config,
        health,
        logs: globalLogs?.logs ?? [],
        logCounts: globalLogs?.counts ?? null,
        logError: logFeed.globalLogError,
        onRetryLogs: logFeed.retryLogs,
        saveState: configActions.saveState,
        hasPendingChanges,
        onExport: configActions.exportConfig
      },
      routesPage: {
        config,
        listen: health?.listen ?? null,
        currentModel: config?.primary.model_override ?? form.primaryModelOverride,
        compactModel: savedCompactModel,
        compactMode: config?.compact.upstream_mode ?? form.upstreamMode,
        hasPendingChanges,
        activeRoute: previewRoute ?? latestLog?.route ?? null,
        activeCompactionMode: previewRoute
          ? configActions.preview?.compaction_mode ?? null
          : latestLog?.compaction_mode ?? null,
        activeRouteSource: previewRoute ? "preview" : latestLog ? "latest" : "none",
        latestLog,
        hasLogSnapshot: globalLogs !== null,
        logError: logFeed.globalLogError,
        onRetryLogs: logFeed.retryLogs,
        codexStatus: health?.codex ?? null,
        clientIdentity: health?.client_identity ?? null,
        onClientIdentityChange: setClientIdentity,
        previewPanel: {
          isPreviewing: configActions.isPreviewing,
          previewPath: configActions.previewPath,
          previewMethod: configActions.previewMethod,
          previewBody: configActions.previewBody,
          previewHeaders: configActions.previewHeaders,
          preview: configActions.preview,
          previewError: configActions.previewError,
          onPathChange: configActions.setPreviewPath,
          onMethodChange: configActions.setPreviewMethod,
          onBodyChange: configActions.setPreviewBody,
          onHeadersChange: configActions.setPreviewHeaders,
          onPreviewSubmit: configActions.previewRoute,
          onPreviewClear: configActions.clearPreview,
          draftAvailable: configActions.draftPreviewAvailable,
          includeDraft: configActions.includeDraft,
          onIncludeDraftChange: configActions.setIncludeDraft
        }
      },
      configPage: {
        actions: configActions,
        health,
        keyActivity: logFeed.keyActivity,
        config,
        configTab,
        form,
        formRevision,
        hasPendingChanges,
        linkedCompactModel,
        onFormChange: setForm,
        onConfigTabChange
      },
      logsPage: {
        // Samples use the live snapshot, not the inactive request-row animation queue.
        logs: currentPage === "samples" ? logs : displayedLogs,
        pendingLogCount: staggeredLogs.pendingCount,
        logCounts: logFeed.logPage.counts,
        providerCounts: logFeed.logPage.provider_counts,
        statusCounts: logFeed.logPage.status_counts,
        totalLogCount: logFeed.logPage.total,
        allLogCount: logFeed.logPage.all_total,
        hostOptions: logFeed.hostOptions,
        modelCounts: logFeed.modelCounts,
        profileOptions,
        hasMoreLogs: logFeed.logPage.has_more,
        isLoadingLogs: logFeed.isLoadingLogs,
        isLoadingMoreLogs: logFeed.isLoadingMoreLogs,
        hasStaleLogs: logFeed.hasStaleLogs,
        routeFilter: logFeed.routeFilter,
        statusFilter: logFeed.statusFilter,
        hostFilter: logFeed.hostFilter,
        searchFilter: logFeed.searchFilter,
        responseModelFilter: logFeed.responseModelFilter,
        keyNameFilter: logFeed.keyNameFilter,
        outcomeFilter: logFeed.outcomeFilter,
        resultCategoryFilter: logFeed.resultCategoryFilter,
        endpointFilter: logFeed.endpointFilter,
        statusCodeFilter: logFeed.statusCodeFilter,
        errorSummaryFilter: logFeed.errorSummaryFilter,
        minDurationMs: logFeed.minDurationMs,
        maxDurationMs: logFeed.maxDurationMs,
        minFirstTokenMs: logFeed.minFirstTokenMs,
        maxFirstTokenMs: logFeed.maxFirstTokenMs,
        minPostFirstTokenMs: logFeed.minPostFirstTokenMs,
        maxPostFirstTokenMs: logFeed.maxPostFirstTokenMs,
        minGenerationTps: logFeed.minGenerationTps,
        maxGenerationTps: logFeed.maxGenerationTps,
        searchRecoveryFilter: logFeed.searchRecoveryFilter,
        sceneFilter: logFeed.sceneFilter,
        profileIdFilter: logFeed.profileIdFilter,
        drilldown: logFeed.drilldown,
        onDrilldownChange: logFeed.setDrilldown,
        onRouteFilterChange: logFeed.setRouteFilter,
        onStatusFilterChange: logFeed.setStatusFilter,
        onHostFilterChange: logFeed.setHostFilter,
        onSearchFilterChange: logFeed.setSearchFilter,
        onResponseModelFilterChange: logFeed.setResponseModelFilter,
        onKeyNameFilterChange: logFeed.setKeyNameFilter,
        onOutcomeFilterChange: logFeed.setOutcomeFilter,
        onResultCategoryFilterChange: logFeed.setResultCategoryFilter,
        onEndpointFilterChange: logFeed.setEndpointFilter,
        onStatusCodeFilterChange: logFeed.setStatusCodeFilter,
        onErrorSummaryFilterChange: logFeed.setErrorSummaryFilter,
        onMinDurationMsChange: logFeed.setMinDurationMs,
        onMaxDurationMsChange: logFeed.setMaxDurationMs,
        onMinFirstTokenMsChange: logFeed.setMinFirstTokenMs,
        onMaxFirstTokenMsChange: logFeed.setMaxFirstTokenMs,
        onMinPostFirstTokenMsChange: logFeed.setMinPostFirstTokenMs,
        onMaxPostFirstTokenMsChange: logFeed.setMaxPostFirstTokenMs,
        onMinGenerationTpsChange: logFeed.setMinGenerationTps,
        onMaxGenerationTpsChange: logFeed.setMaxGenerationTps,
        onSearchRecoveryFilterChange: logFeed.setSearchRecoveryFilter,
        onSceneFilterChange: logFeed.setSceneFilter,
        onProfileIdFilterChange: logFeed.setProfileIdFilter,
        onLoadMore: logFeed.loadMoreLogs,
        onRetryLogs: logFeed.retryLogs,
        livePaused: logFeed.livePaused,
        pausedLiveCount: logFeed.pausedLiveCount,
        onToggleLivePaused: logFeed.toggleLivePaused,
        onApplyLogView: logFeed.applyLogView,
        error: logFeed.logError
      }
    },
    profileDeleteDialog: healthMode
      ? null
      : {
          candidate: configActions.profileDeleteCandidate,
          claudeProfileError: configActions.claudeProfileError,
          claudeProfileState: configActions.claudeProfileState,
          codexProfileError: configActions.profileError,
          codexProfileState: configActions.profileState,
          onCancel: () => configActions.setProfileDeleteCandidate(null),
          onConfirm: configActions.confirmDeleteSelectedProfile
        },
    sidebarHealth: health,
    hasPendingChanges
  };
}

function subscribeDocumentVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

function readDocumentVisibility(): boolean {
  return document.visibilityState === "visible";
}

function readServerVisibility(): boolean {
  return true;
}
