import { useEffect, useMemo, useState } from "react";
import { MotionConfig } from "framer-motion";
import { useDocumentTitle } from "../hooks/useDocumentTitle.js";
import { useUnsavedChangesGuard } from "../hooks/useUnsavedChangesGuard.js";
import { CommandPalette } from "../shared/CommandPalette.js";
import { KeyboardHelpDialog } from "../shared/KeyboardHelpDialog.js";
import { buildLogSearchCommand, buildOpenRequestCommand, buildSavedLogViewCommands, buildStudioCommands, isCommandPaletteShortcut, isEditableTarget } from "../shared/studio-commands.js";
import { readLogViews } from "../logs/log-views.js";
import { useThemeMode } from "../hooks/useThemeMode.js";
import { StudioSidebar } from "../layout/StudioSidebar.js";
import { ProfileDeleteDialogHost } from "./ProfileDeleteDialogHost.js";
import { preloadStudioPagesWhenIdle } from "./studio-page-chunks.js";
import { StudioPageOutlet } from "./StudioPageOutlet.js";
import { useStudioNavigation } from "./useStudioNavigation.js";
import { useStudioPageModels } from "./useStudioPageModels.js";

export function StudioApp() {
  const navigation = useStudioNavigation();
  const [themeMode, setThemeMode] = useThemeMode();
  const pageModels = useStudioPageModels({
    currentPage: navigation.currentPage,
    configTab: navigation.configTab,
    healthMode: navigation.healthMode,
    pageMode: navigation.pageMode,
    onConfigTabChange: navigation.navigateToConfigTab
  });
  useDocumentTitle(navigation.pageMode, pageModels.hasPendingChanges);
  useUnsavedChangesGuard(pageModels.hasPendingChanges);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [keyboardHelpOpen, setKeyboardHelpOpen] = useState(false);
  const closeCommandPalette = () => setCommandPaletteOpen(false);
  const commands = useMemo(() => buildStudioCommands({
    onNavigate: navigation.navigateTo,
    onNavigateConfigTab: navigation.navigateToConfigTab,
    onClose: closeCommandPalette,
    health: pageModels.sidebarHealth,
    themeMode,
    onThemeModeChange: setThemeMode,
    onExport: pageModels.pageOutlet.dashboardPage.onExport,
    onSaveConfig: pageModels.pageOutlet.currentPage === "config" && pageModels.hasPendingChanges
      ? () => pageModels.pageOutlet.configPage.actions.saveConfig()
      : undefined,
    onRefreshHealth: pageModels.pageOutlet.healthPage.onRefresh,
    onRefreshLogs: pageModels.pageOutlet.logsPage.onRetryLogs,
    onToggleLiveLogs: pageModels.pageOutlet.logsPage.onToggleLivePaused,
    onOpenErrorLogs: () => {
      pageModels.pageOutlet.onLogErrorFilter();
      navigation.navigateTo("logs");
    },
    logsLivePaused: pageModels.pageOutlet.logsPage.livePaused,
    pausedLogCount: pageModels.pageOutlet.logsPage.pausedLiveCount,
    onShowShortcuts: () => setKeyboardHelpOpen(true)
  }), [
    navigation.navigateTo,
    navigation.navigateToConfigTab,
    pageModels.sidebarHealth,
    pageModels.pageOutlet.currentPage,
    pageModels.hasPendingChanges,
    pageModels.pageOutlet.configPage.actions.saveConfig,
    pageModels.pageOutlet.dashboardPage.onExport,
    pageModels.pageOutlet.healthPage.onRefresh,
    pageModels.pageOutlet.logsPage.onRetryLogs,
    pageModels.pageOutlet.logsPage.onToggleLivePaused,
    pageModels.pageOutlet.onLogErrorFilter,
    pageModels.pageOutlet.logsPage.livePaused,
    pageModels.pageOutlet.logsPage.pausedLiveCount,
    themeMode,
    setThemeMode
  ]);

  useEffect(() => preloadStudioPagesWhenIdle(), []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isCommandPaletteShortcut(event)) {
        event.preventDefault();
        setCommandPaletteOpen((open) => !open);
        return;
      }
      if (event.key === "?" && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditableTarget(event.target)) {
        event.preventDefault();
        setKeyboardHelpOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <MotionConfig reducedMotion="user">
      <a
        className="skip-link"
        href="#studio-main"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("studio-main")?.focus();
        }}
      >
        跳到主内容
      </a>
      <div className="app-shell">
        <StudioSidebar
          currentPage={navigation.currentPage}
          onNavigate={navigation.navigateTo}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          health={pageModels.sidebarHealth}
          themeMode={themeMode}
          onThemeModeChange={setThemeMode}
        />

        <main id="studio-main" className="main-content" tabIndex={-1}>
          <StudioPageOutlet {...pageModels.pageOutlet} onNavigate={navigation.navigateTo} />
        </main>

        {pageModels.profileDeleteDialog && (
          <ProfileDeleteDialogHost {...pageModels.profileDeleteDialog} />
        )}
      </div>
      <CommandPalette
        open={commandPaletteOpen}
        onClose={closeCommandPalette}
        commands={commands}
        extraCommands={(query) => {
          const viewCommands = buildSavedLogViewCommands(readLogViews(), (view) => {
            pageModels.pageOutlet.logsPage.onApplyLogView?.(view.filters);
            navigation.navigateTo("logs");
          }, query);
          const openCommand = buildOpenRequestCommand(query, (requestId) => {
            navigation.navigateTo("logs");
            pageModels.pageOutlet.onLogOpen(requestId);
          });
          const searchCommand = buildLogSearchCommand(query, (search) => {
            pageModels.pageOutlet.onLogSearch(search);
            navigation.navigateTo("logs");
          });
          return [
            ...viewCommands,
            ...(openCommand ? [openCommand] : []),
            ...(searchCommand ? [searchCommand] : [])
          ];
        }}
      />
      <KeyboardHelpDialog open={keyboardHelpOpen} onClose={() => setKeyboardHelpOpen(false)} />
    </MotionConfig>
  );
}
