import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type {
  ConfigDraftDiff,
  ConfigProfileScope,
  HealthResponse,
  PublicConfig,
  StudioKeyActivityEvent
} from "../../shared/types.js";
import {
  ConfigImportExportPanel
} from "./ConfigImportExportPanel.js";
import { ConfigBackupsPanel } from "./ConfigBackupsPanel.js";
import { ConfigDiffView } from "./ConfigDiffView.js";
import { CONFIG_TABS } from "./config-tabs.js";
import { adoptImportedConnections, changedConfigAreas, changedConfigFieldGroups, changedConfigTabs, formToPatch, IMPORT_CONNECTION_CONFLICT_MESSAGE } from "./config-form-state.js";
import { ConfigModelPanel } from "./ConfigModelPanel.js";
import { ConfigProfilesPanel } from "./ConfigProfilesPanel.js";
import { OAuthProfilesPanel } from "./OAuthProfilesPanel.js";
import { ConfigSaveBar } from "./ConfigSaveBar.js";
import { ConfigSaveAsNewProfileDialog } from "./ConfigSaveAsNewProfileDialog.js";
import { ListenAddressPanel } from "./ListenAddressPanel.js";
import { LoggingStoragePanel } from "./LoggingStoragePanel.js";
import { RouteConfigPanel } from "./RouteConfigPanel.js";
import { SearchFallbackPanel } from "./SearchFallbackPanel.js";
import { TimeoutSettingsPanel } from "./TimeoutSettingsPanel.js";
import {
  compactModeLabel,
  nextUniqueProfileName,
  profileItemId,
  profileScopeState
} from "./profile-utils.js";
import type { ConfigFormState, ConfigTab } from "./types.js";
import type { ConfigActions } from "../hooks/useConfigActions.js";
import { api, errorSummary } from "../shared/api.js";
import { isConfigSaveShortcut } from "../shared/studio-commands.js";

export type ConfigDisplayScope = ConfigProfileScope | "all";

export function ConfigPage({
  actions,
  config,
  health,
  configTab,
  form,
  formRevision = null,
  hasPendingChanges,
  linkedCompactModel,
  keyActivity,
  displayScope,
  onDisplayScopeChange: setDisplayScope,
  onFormChange,
  onConfigTabChange,
  onOpenSearchRecoveryLogs
}: {
  actions: ConfigActions;
  config: PublicConfig | null;
  health?: HealthResponse | null;
  configTab: ConfigTab;
  form: ConfigFormState;
  formRevision?: string | null;
  hasPendingChanges: boolean;
  linkedCompactModel: string;
  keyActivity?: StudioKeyActivityEvent[];
  displayScope: ConfigDisplayScope;
  onDisplayScopeChange: (scope: ConfigDisplayScope) => void;
  onFormChange: Dispatch<SetStateAction<ConfigFormState>>;
  onConfigTabChange: (tab: ConfigTab) => void;
  /** Opens the logs page narrowed to requests that used search fallback. */
  onOpenSearchRecoveryLogs?: () => void;
}) {
  const [crossScopeDraft, setCrossScopeDraft] = useState<CrossScopeProfileDraft | null>(null);
  const [profileToLocate, setProfileToLocate] = useState<{ scope: ConfigProfileScope; id: string } | null>(null);
  const [profileFilterQuery, setProfileFilterQuery] = useState("");
  const [oauthExpanded, setOAuthExpanded] = useState(false);
  const [draftDiff, setDraftDiff] = useState<ConfigDraftDiff | null>(null);
  const [draftDiffState, setDraftDiffState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [draftDiffError, setDraftDiffError] = useState<string | null>(null);
  const draftDiffRequest = useRef(0);
  const visibleScope = configTab === "profiles" || displayScope !== "all" ? displayScope : "codex";
  const hasClientScope = configTab !== "logging" && configTab !== "portable" && configTab !== "search";
  const tab = CONFIG_TABS.find((item) => item.id === configTab)!;
  const changedAreas = config ? changedConfigAreas(config, form) : [];
  const dirtyTabs = config ? changedConfigTabs(config, form) : [];
  const changedFieldGroups = config ? changedConfigFieldGroups(config, form) : [];
  const changedFieldCount = changedFieldGroups.reduce((total, group) => total + group.fields.length, 0);
  const scopeState = config && visibleScope !== "all" ? profileScopeState(config, visibleScope) : null;
  const activeProfile = scopeState?.profiles.find((profile) => profile.id === scopeState.active_profile_id);
  const importWorkflow = actions.importWorkflow;
  // The profile card renders these on the profiles tab only, but the save bar's
  // dialogs are reachable from every tab.
  const profileErrors = {
    codex: actions.profileError,
    claude: actions.claudeProfileError
  };

  useEffect(() => {
    if (!profileToLocate) return;
    const target = document.getElementById(profileItemId(profileToLocate.scope, profileToLocate.id));
    // Locating a card must not select it: selection resets the profile-name draft.
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "center", behavior: "auto" });
    setProfileToLocate(null);
  }, [profileToLocate]);

  useEffect(() => {
    draftDiffRequest.current += 1;
    setDraftDiff(null);
    setDraftDiffState("idle");
    setDraftDiffError(null);
  }, [form, formRevision, config?.revision]);

  async function loadDraftDiff() {
    if (!config || !formRevision || form.importConnectionConflict) return;
    const request = ++draftDiffRequest.current;
    setDraftDiffState("loading");
    setDraftDiffError(null);
    try {
      const diff = await api<ConfigDraftDiff>(`/api/config/diff?revision=${encodeURIComponent(formRevision)}`, {
        method: "POST",
        body: JSON.stringify(formToPatch(form))
      });
      if (request !== draftDiffRequest.current) return;
      setDraftDiff(diff);
      setDraftDiffState("ready");
    } catch (error) {
      if (request !== draftDiffRequest.current) return;
      setDraftDiff(null);
      setDraftDiffState("error");
      setDraftDiffError(errorSummary(error));
    }
  }

  useEffect(() => {
    if (!config || !hasPendingChanges) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isConfigSaveShortcut(event)) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      if (actions.saveState === "saving") return;
      void actions.saveConfig();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [config, hasPendingChanges, actions.saveState, actions.saveConfig]);

  return (
    <>
      <div className="page-header config-page-header">
        <div className="config-page-copy">
          <h2>{tab.title}</h2>
          <p className="page-description">{tab.description}</p>
          {hasClientScope && configTab !== "profiles" && (
            <p className="config-running-context">
              当前运行：<strong>{!config ? "等待运行配置" : activeProfile?.name ?? "独立运行配置"}</strong>
            </p>
          )}
        </div>
        <div className="config-page-tools">
          {hasClientScope && (
            <div className="client-scope-switch" role="group" aria-label="配置展示客户端">
              {(configTab === "profiles"
                ? ([["all", "全部"], ["codex", "Codex"], ["claude", "Claude"]] as const)
                : ([["codex", "Codex"], ["claude", "Claude"]] as const)
              ).map(([scope, label]) => (
                <button key={scope} type="button" className={visibleScope === scope ? "is-active" : ""}
                  aria-pressed={visibleScope === scope} onClick={() => setDisplayScope(scope)}>
                  {label}
                </button>
              ))}
            </div>
          )}
        {hasPendingChanges && config ? (
          <details className="config-draft-changes">
            <summary className="status-pill is-warn">
              待应用：{changedAreas.join(" / ") || "配置改动"}
              <span className="config-draft-count">{changedFieldCount} 项</span>
            </summary>
            <div className="config-draft-panel">
              <div className="config-draft-panel-head">
                <strong>未保存改动</strong>
                <span>{changedFieldCount} 项</span>
              </div>
              {changedFieldGroups.map((group) => (
                <section key={group.tab} className="config-draft-group" aria-label={`${group.label} 改动`}>
                  <h3>{group.label}</h3>
                  <ul>{group.fields.map((field) => <li key={field}>{field}</li>)}</ul>
                </section>
              ))}
              <section className="config-draft-diff" aria-label="草稿字段差异">
                <div className="config-draft-diff-head">
                  <strong>字段级差异</strong>
                  <button
                    type="button"
                    className="btn btn-sm config-draft-diff-load"
                    disabled={!config || !formRevision || form.importConnectionConflict || draftDiffState === "loading"}
                    title={
                      form.importConnectionConflict
                        ? "请先处理导入连接冲突。"
                        : !formRevision
                          ? "草稿版本尚未就绪。"
                          : "比较当前已保存配置与草稿的公开字段值。"
                    }
                    onClick={() => void loadDraftDiff()}
                  >
                    {draftDiffState === "loading"
                      ? "正在计算差异..."
                      : draftDiffState === "ready" || draftDiffState === "error"
                        ? "刷新差异"
                        : "查看字段差异"}
                  </button>
                </div>
                {draftDiffState === "error" && (
                  <div className="error-banner" role="alert">差异预览失败：{draftDiffError}</div>
                )}
                {draftDiffState === "ready" && draftDiff && (
                  <ConfigDiffView
                    changes={draftDiff.changes}
                    truncated={draftDiff.truncated}
                    emptyText="草稿与当前已保存配置一致。"
                    afterLabel="草稿"
                    afterNote="保存后使用草稿值"
                  />
                )}
              </section>
              <p>保存后写入运行时与绑定档案。</p>
            </div>
          </details>
        ) : (
          <span className={`status-pill ${hasPendingChanges ? "is-warn" : ""}`}>
            {!config ? "等待配置数据" : hasPendingChanges ? `待应用：${changedAreas.join(" / ") || "配置改动"}` : "与已保存配置一致"}
          </span>
        )}
        </div>
      </div>

      <div className="config-layout">
        {form.importConnectionConflict && (
          <div className="error-banner config-import-conflict" role="alert">
            <span>{IMPORT_CONNECTION_CONFLICT_MESSAGE}</span>
            <button type="button" className="btn btn-sm" disabled={!config}
              onClick={() => config && onFormChange((current) => adoptImportedConnections(current, config))}>
              采用已保存连接，保留其他编辑
            </button>
          </div>
        )}
        <div
          className="config-section"
          onFocusCapture={(event) => {
            const target = event.target;
            // Pointer focus must not scroll the button between pointerdown and
            // pointerup, otherwise the user's click lands on a different element.
            if (!(target instanceof HTMLElement) || !target.matches("input, select, textarea, button, summary, [tabindex]") || !target.matches(":focus-visible")) {
              return;
            }
            const saveBar = document.querySelector<HTMLElement>(".config-save-bar");
            if (!saveBar || saveBar.contains(target)) return;
            const field = target.getBoundingClientRect();
            const bar = saveBar.getBoundingClientRect();
            if (field.bottom > bar.top - 12 && field.top < bar.bottom) {
              target.scrollIntoView({ block: "center", behavior: "auto" });
            }
          }}
        >
          <div className="tab-bar config-tab-bar" role="tablist" aria-label="配置分类">
            {/*
              Roving tabindex plus arrow keys: a tablist is one stop in the page's
              tab order, and the arrows move between the tabs inside it. Every tab
              being separately tabbable worked but made the keyboard user walk the
              whole bar to reach what follows it.
            */}
            {CONFIG_TABS.map((tabItem, index) => {
              const dirty = dirtyTabs.includes(tabItem.id);
              return <button
                type="button"
                role="tab"
                id={`config-tab-${tabItem.id}`}
                aria-controls={`config-panel-${tabItem.id}`}
                aria-selected={configTab === tabItem.id}
                tabIndex={configTab === tabItem.id ? 0 : -1}
                key={tabItem.id}
                className={`config-tab ${configTab === tabItem.id ? "is-active" : ""} ${dirty ? "is-dirty" : ""}`}
                data-dirty={dirty ? "true" : undefined}
                title={dirty ? "此页签有未保存改动" : undefined}
                onClick={() => onConfigTabChange(tabItem.id)}
                onKeyDown={(event) => {
                  const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
                  if (delta === 0) {
                    return;
                  }
                  event.preventDefault();
                  const next = CONFIG_TABS[(index + delta + CONFIG_TABS.length) % CONFIG_TABS.length];
                  onConfigTabChange(next.id);
                  document.getElementById(`config-tab-${next.id}`)?.focus();
                }}
              >
                {tabItem.label}
                {dirty && <span className="config-tab-dirty" aria-hidden="true" />}
              </button>;
            })}
          </div>

          <div
            id={`config-panel-${configTab}`}
            role="tabpanel"
            aria-labelledby={`config-tab-${configTab}`}
          >
            {!config && configTab !== "profiles" && configTab !== "portable" && (
              <p className="page-description" role="status">正在等待配置数据，加载成功后即可编辑。</p>
            )}
            {configTab === "profiles" && (
              <ConfigProfilesPanel
                config={config}
                profileName={actions.profileName}
                profileCreateMode={actions.profileCreateMode}
                claudeProfileCreateMode={actions.claudeProfileCreateMode}
                onCreateModeChange={actions.setProfileCreateMode}
                selectedProfileId={actions.selectedProfileId}
                profileState={actions.profileState}
                profileError={actions.profileError}
                claudeProfileName={actions.claudeProfileName}
                selectedClaudeProfileId={actions.selectedClaudeProfileId}
                claudeProfileState={actions.claudeProfileState}
                claudeProfileError={actions.claudeProfileError}
                onProfileNameChange={actions.setProfileName}
                onClaudeProfileNameChange={actions.setClaudeProfileName}
                onSelectedProfileChange={actions.selectConfigProfile}
                onSaveProfile={actions.saveConfigProfile}
                onApplyProfile={actions.applySelectedProfile}
                onUpdateProfile={actions.updateSelectedProfile}
                onReorderProfiles={actions.reorderProfiles}
                onDuplicateProfile={actions.duplicateSelectedProfile}
                onCreateProfileForOtherScope={(profile) => {
                  if (!config) return;
                  setCrossScopeDraft({
                    sourceProfile: profile,
                    revision: config.revision,
                    targetScope: profile.scope === "codex" ? "claude" : "codex"
                  });
                }}
                onDeleteProfile={actions.requestDeleteSelectedProfile}
                filterQuery={profileFilterQuery}
                onFilterQueryChange={setProfileFilterQuery}
                displayScope={displayScope}
              />
            )}

            {configTab === "profiles" && (
              <details className="config-advanced-settings" open={oauthExpanded}
                onToggle={(event) => setOAuthExpanded(event.currentTarget.open)}>
                <summary>厂商授权与连接管理 · Codex / Claude 共享</summary>
                <OAuthProfilesPanel config={config} onConfigChange={actions.receiveOAuthConfig}
                  onProfileLocate={(scope, id) => {
                    setProfileFilterQuery("");
                    setDisplayScope(scope);
                    setProfileToLocate({ scope, id });
                  }} />
              </details>
            )}

            {configTab === "routes" && config && (
              <>
                <RouteConfigPanel
                  config={config}
                  keyActivity={keyActivity}
                  form={form}
                  onFormChange={onFormChange}
                  onManageOAuth={() => {
                    setOAuthExpanded(true);
                    onConfigTabChange("profiles");
                  }}
                  scope={displayScope === "all" ? "codex" : displayScope}
                />
                <ListenAddressPanel
                  form={form}
                  onFormChange={onFormChange}
                  savedListen={config.listen}
                  currentListen={health?.listen ?? null}
                />
                <TimeoutSettingsPanel form={form} onFormChange={onFormChange} />
              </>
            )}

            {configTab === "model" && config && (
              <ConfigModelPanel
                config={config}
                form={form}
                linkedCompactModel={linkedCompactModel}
                onFormChange={onFormChange}
                onUnlockCompactModel={actions.unlockCompactModel}
                onRestoreLinkedMode={actions.restoreLinkedMode}
                scope={displayScope === "all" ? "codex" : displayScope}
              />
            )}

            {configTab === "search" && config && (
              <SearchFallbackPanel form={form} onFormChange={onFormChange} onOpenLogs={onOpenSearchRecoveryLogs} />
            )}

            {configTab === "logging" && config && (
              <LoggingStoragePanel form={form} onFormChange={onFormChange} maintenance={actions.bodyMaintenance} health={health} />
            )}

            {configTab === "portable" && (
              <>
                <ConfigImportExportPanel
                  config={config}
                  importCandidate={importWorkflow.importCandidate}
                  importState={importWorkflow.importState}
                  importError={importWorkflow.importError}
                  importSubmission={importWorkflow.importSubmission}
                  importPreview={importWorkflow.importPreview}
                  importPreviewState={importWorkflow.importPreviewState}
                  importPreviewError={importWorkflow.importPreviewError}
                  onFileChange={importWorkflow.handleImportFileChange}
                  onRetryImportPreview={importWorkflow.retryImportPreview}
                  onExportConfig={actions.exportConfig}
                  onExportSavedConfig={actions.exportSavedConfig}
                  onConfirmImport={importWorkflow.confirmImportConfig}
                  onClearImport={importWorkflow.clearImportCandidate}
                />
                <ConfigBackupsPanel
                  restoreBackup={actions.restoreConfigBackup}
                  deleteBackup={actions.deleteConfigBackup}
                  hasPendingChanges={hasPendingChanges}
                />
              </>
            )}
          </div>
        </div>

        {configTab !== "portable" && (
          <ConfigSaveBar
            config={config}
            saveState={actions.saveState}
            saveError={actions.saveError}
            saveConflict={actions.saveConflict}
            hasPendingChanges={hasPendingChanges}
            changedAreas={changedAreas}
            profileErrors={profileErrors}
            onSaveConfig={actions.saveConfig}
            onDiscardDraft={actions.discardDraft}
            onOverrideSaveConflict={actions.overrideSaveConflict}
            onSaveProfileAsNew={actions.saveConfigProfile}
          />
        )}
      </div>

      {crossScopeDraft && (
        <CrossScopeProfileDialog
          config={config}
          draft={crossScopeDraft}
          profileErrors={profileErrors}
          onCancel={() => setCrossScopeDraft(null)}
          onConfirm={async (scope, name) => {
            const ok = await actions.duplicateSelectedProfile(
              crossScopeDraft.sourceProfile.scope,
              crossScopeDraft.sourceProfile.id,
              { targetScope: scope, name, revision: crossScopeDraft.revision }
            );
            if (ok) {
              setCrossScopeDraft(null);
            }
            return ok;
          }}
        />
      )}
    </>
  );
}

type CrossScopeProfileDraft = {
  sourceProfile: PublicConfig["profiles"][number];
  revision: string;
  targetScope: ConfigProfileScope;
};

function CrossScopeProfileDialog({
  config,
  draft,
  profileErrors,
  onCancel,
  onConfirm
}: {
  config: PublicConfig | null;
  draft: CrossScopeProfileDraft;
  profileErrors: Record<ConfigProfileScope, string | null>;
  onCancel: () => void;
  onConfirm: (scope: ConfigProfileScope, name: string) => void | Promise<boolean>;
}) {
  const targetLabel = draft.targetScope === "codex" ? "Codex" : "Claude";
  const existingNames = config
    ? profileScopeState(config, draft.targetScope).profiles.map((profile) => profile.name)
    : [];
  const suggestedName = nextUniqueProfileName(draft.sourceProfile.name, existingNames);
  const routes = crossScopeRoutePreview(draft);

  return (
    <ConfigSaveAsNewProfileDialog
      config={config}
      initialName={suggestedName}
      initialScope={draft.targetScope}
      scopeLocked
      profileErrors={profileErrors}
      title={`创建为 ${targetLabel} 档案`}
      description={draft.sourceProfile.oauth_account_id || draft.sourceProfile.compact_oauth_account_id
        ? `将「${draft.sourceProfile.name}」的地址与凭据复制到 ${targetLabel}；OAuth 路由保留连接及厂商协议，模型采用目标端默认值。不会自动应用或覆盖已有档案。`
        : `将「${draft.sourceProfile.name}」的地址与凭据（含环境变量引用）复制到 ${targetLabel}。上游协议与模型改用 ${targetLabel} 默认值；不会自动应用，目标端现有档案保持不变。`}
      submitLabel={`创建 ${targetLabel} 档案`}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="config-preview-result cross-scope-profile-preview" aria-label="待创建档案路由预览">
        <div className="cross-scope-route">
          <span>主路由</span>
          <strong>{routes.primaryUrl || "未配置"}</strong>
          <small>沿用源凭据</small>
        </div>
        <div className="cross-scope-route">
          <span>压缩路由</span>
          <strong>{routes.compactUrl || "未配置"}</strong>
          <small>沿用源凭据 · {compactModeLabel(routes.compactMode)}</small>
        </div>
      </div>
    </ConfigSaveAsNewProfileDialog>
  );
}

/**
 * Read off the source profile, not a local draft: the server builds the copy, and
 * the only fields it carries across scopes are the URLs and the compact mode shown
 * here. Manual routes reset their protocol to the destination's default; OAuth
 * routes keep the provider-bound protocol with the account reference.
 */
function crossScopeRoutePreview(draft: CrossScopeProfileDraft) {
  const source = draft.sourceProfile;
  return source.scope === "codex"
    ? {
        primaryUrl: source.primary_base_url ?? "",
        compactUrl: source.compact_base_url ?? "",
        // A profile saved before the mode was stored reports null; the copy lands
        // on the destination default, which is what "复用主上游" describes.
        compactMode: source.compact_upstream_mode ?? "primary"
      }
    : {
        primaryUrl: source.claude_primary_base_url ?? "",
        compactUrl: source.claude_compact_base_url ?? "",
        compactMode: source.claude_compact_upstream_mode ?? "primary"
      };
}
