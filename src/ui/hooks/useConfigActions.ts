import { type Dispatch, type FormEvent, type SetStateAction, useRef, useState } from "react";
import type {
  CompactGateConfig,
  ConfigProfileScope,
  PublicConfig
} from "../../shared/types.js";
import {
  formAfterConfigConflict,
  formAfterConfigImport,
  formFromConfig,
  formToPatch,
  isFormDirty
} from "../config/config-form-state.js";
import type { ConfigFormState, SaveState } from "../config/types.js";
import type { ConfigWriteForm } from "../config/studio-config-state.js";
import { useConfigImportWorkflow } from "../config/useConfigImportWorkflow.js";
import { api, errorSummary } from "../shared/api.js";
import { createConfigProfileCollectionActions } from "./configProfileCollectionActions.js";
import { createConfigProfilePersistenceActions } from "./configProfilePersistenceActions.js";
import { useRoutePreviewAction } from "./useRoutePreviewAction.js";
import { useScopedProfileControls } from "./useScopedProfileControls.js";
import { useLogBodyMaintenance } from "./useLogBodyMaintenance.js";

export function useConfigActions({
  config,
  form,
  discardDraft = () => undefined,
  linkedCompactModel,
  draftRevision,
  formRevision,
  formBaseline,
  commitConfig,
  trackDraftWrite,
  applyWrittenConfig,
  applyProfileConfig,
  setConfig,
  setForm,
  refreshHealthAfterWrite
}: {
  config: PublicConfig | null;
  form: ConfigFormState;
  /** Restores the saved configuration; callers without a bootstrap use a no-op. */
  discardDraft?: () => void;
  linkedCompactModel: string;
  draftRevision: number;
  formRevision: string | null;
  formBaseline: PublicConfig | null;
  commitConfig: (config: PublicConfig, submittedRevision: number, submittedForm: ConfigFormState) => Promise<void>;
  trackDraftWrite: <T>(write: () => Promise<T>) => Promise<T>;
  applyWrittenConfig: (config: PublicConfig) => Promise<void>;
  applyProfileConfig: (config: PublicConfig, scope: ConfigProfileScope) => Promise<void>;
  setConfig: (config: PublicConfig, form?: ConfigWriteForm) => Promise<void>;
  setForm: Dispatch<SetStateAction<ConfigFormState>>;
  refreshHealthAfterWrite: () => Promise<void>;
}) {
  const formRef = useRef(form);
  formRef.current = form;
  const draftPreviewAvailable = Boolean(config && isFormDirty(config, form) && !form.importConnectionConflict);
  const routePreview = useRoutePreviewAction(config?.revision ?? null, config ? {
    available: draftPreviewAvailable,
    getPatch: () => formToPatch(formRef.current),
    revision: formRevision,
    baselineRevision: formBaseline?.revision ?? null,
    version: form
  } : null);
  const importWorkflow = useConfigImportWorkflow({ onImportConfig: importConfig });
  const bodyMaintenance = useLogBodyMaintenance();
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveRequest = useRef(0);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportRequest = useRef(0);
  const exportWithDraft = useRef(true);
  // A save refused for a superseded revision is the one error the operator can
  // resolve without losing the draft, so it gets its own affordance instead of a
  // dead end that only a browser reload clears.
  const [saveConflict, setSaveConflict] = useState(false);
  const {
    claudeProfileError,
    claudeProfileName,
    claudeProfileCreateMode,
    claudeProfileState,
    profileDeleteCandidate,
    profileError,
    profileName,
    profileCreateMode,
    setProfileCreateMode,
    profileState,
    scopedProfileAccessors,
    selectedClaudeProfileId,
    selectedProfileId,
    setClaudeProfileName,
    setProfileDeleteCandidate,
    setProfileName
  } = useScopedProfileControls(config);
  const persistenceActions = createConfigProfilePersistenceActions({
    config,
    form,
    formRevision,
    setConfig,
    trackDraftWrite,
    applyProfileConfig,
    refreshHealthAfterWrite,
    scopedProfileAccessors
  });
  const collectionActions = createConfigProfileCollectionActions({
    config,
    profileDeleteCandidate,
    onConfigChange: applyWrittenConfig,
    setProfileDeleteCandidate,
    scopedProfileAccessors
  });

  async function exportConfig(includeDraft = true) {
    if (!config) {
      return;
    }
    const request = ++exportRequest.current;
    exportWithDraft.current = includeDraft;

    try {
      if (includeDraft && (!formRevision || formBaseline?.revision !== formRevision)) {
        throw new Error("草稿版本尚未就绪，请重新加载配置后再导出。");
      }
      const payload = includeDraft ? await api<CompactGateConfig>(`/api/config/export?revision=${encodeURIComponent(formRevision!)}`, {
        method: "POST", body: JSON.stringify(formToPatch(form))
      }) : await api<CompactGateConfig>("/api/config/export");
      const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], {
        type: "application/json"
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "compactgate.json";
      link.click();
      URL.revokeObjectURL(url);
      if (request === exportRequest.current) setExportError(null);
    } catch (error) {
      if (request !== exportRequest.current) return;
      const summary = errorSummary(error);
      setExportError(/superseded revision/i.test(summary)
        ? "配置已在其他页面或调度中更新，未导出混合版本。请先处理草稿冲突，或选择“仅导出已保存配置”。"
        : /redacted credentials/i.test(summary) ? "地址含有其他连接的隐藏凭据，请填写完整地址或重新选择已保存连接。"
        : summary);
    }
  }

  async function importConfig(payload: unknown) {
    const request = saveRequest.current;
    const submittedDraft = form;
    await trackDraftWrite(async () => {
      const nextConfig = await api<PublicConfig>("/api/config/import", {
        method: "POST", body: JSON.stringify(payload)
      });
      await setConfig(nextConfig, (current, adopted) => adopted && nextConfig.revision !== config?.revision
        ? current : formAfterConfigImport(current, submittedDraft, nextConfig));
    });
    if (request === saveRequest.current) {
      // A completed import supersedes earlier saves, but never a later save attempt.
      saveRequest.current++;
      setSaveError(null);
      setSaveConflict(false);
      setSaveState("idle");
    }
    // The follow-up owns clearing prior errors together with its health result.
    await refreshHealthAfterWrite();
  }

  async function restoreConfigBackup(backupId: string): Promise<void> {
    const request = saveRequest.current;
    await trackDraftWrite(async () => {
      const nextConfig = await api<PublicConfig>("/api/config/backups/restore", {
        method: "POST",
        body: JSON.stringify({ backup_id: backupId, confirm: true })
      });
      await setConfig(nextConfig, formFromConfig(nextConfig));
    });
    if (request === saveRequest.current) {
      saveRequest.current++;
      setSaveError(null);
      setSaveConflict(false);
      setSaveState("idle");
    }
    await refreshHealthAfterWrite();
  }

  async function deleteConfigBackup(backupId: string): Promise<void> {
    await api("/api/config/backups", {
      method: "DELETE",
      body: JSON.stringify({ backup_id: backupId, confirm: true })
    });
  }

  async function submitConfigPatch(revision: string | null | undefined, resolveConflict = false) {
    const request = ++saveRequest.current;
    const submittedRevision = draftRevision;
    setSaveState("saving");
    setSaveError(null);
    setSaveConflict(false);

    try {
      const submittedForm = resolveConflict && formBaseline && config
        ? formAfterConfigConflict(form, formBaseline, config) : form;
      if (submittedForm.importConnectionConflict) setForm(current => ({ ...current, importConnectionConflict: true }));
      await trackDraftWrite(async () => {
        const nextConfig = await api<PublicConfig>("/api/config", {
          method: "PATCH",
          body: JSON.stringify({ ...formToPatch(submittedForm), revision })
        });
        if (resolveConflict && formBaseline && config) await setConfig(nextConfig,
          current => formAfterConfigConflict(current, formBaseline, config, { submitted: form, result: nextConfig }));
        else await commitConfig(nextConfig, submittedRevision, form);
      });
      if (request === saveRequest.current) {
        setSaveState("saved");
        window.setTimeout(() => {
          if (request === saveRequest.current) setSaveState("idle");
        }, 1400);
      }
    } catch (error) {
      const summary = errorSummary(error);
      if (request === saveRequest.current) {
        setSaveState("error");
        setSaveError(summary);
        setSaveConflict(/superseded revision/i.test(summary));
      }
      return;
    }
    await refreshHealthAfterWrite();
  }

  async function saveConfig(event?: FormEvent) {
    event?.preventDefault();
    // Pin the snapshot this form was built from — `formRevision`, not
    // `config.revision`: a snapshot broadcast by another tab refreshes the
    // baseline while this draft survives, and sending the refreshed value would
    // let the server accept the very lost update the guard rejects.
    await submitConfigPatch(formRevision);
  }

  /**
   * Merge edited fields onto the latest snapshot; only a successful write
   * advances the baseline that owns omitted credentials.
   */
  async function overrideSaveConflict(event: FormEvent) {
    event.preventDefault();
    if (config && formBaseline) await submitConfigPatch(config.revision, true);
  }

  function unlockCompactModel() {
    setForm((previous) => ({
      ...previous,
      modelMode: "custom",
      modelOverride: previous.modelOverride || linkedCompactModel
    }));
  }

  function restoreLinkedMode() {
    setForm((previous) => ({
      ...previous,
      modelMode: "linked",
      modelOverride: ""
    }));
  }

  return {
    ...persistenceActions,
    ...collectionActions,
    ...routePreview,
    draftPreviewAvailable,
    claudeProfileError,
    claudeProfileName,
    claudeProfileCreateMode,
    claudeProfileState,
    discardDraft,
    exportConfig,
    exportError,
    exportSavedConfig: () => exportConfig(false),
    retryExport: () => exportConfig(exportWithDraft.current),
    importConfig,
    restoreConfigBackup,
    deleteConfigBackup,
    importWorkflow,
    bodyMaintenance,
    profileDeleteCandidate,
    profileError,
    profileName,
    profileCreateMode,
    setProfileCreateMode,
    profileState,
    receiveOAuthConfig: applyWrittenConfig,
    overrideSaveConflict,
    restoreLinkedMode,
    saveConfig,
    saveConflict,
    saveError,
    saveState,
    selectedClaudeProfileId,
    selectedProfileId,
    setClaudeProfileName,
    setProfileDeleteCandidate,
    setProfileName,
    unlockCompactModel
  };
}

export type ConfigActions = ReturnType<typeof useConfigActions>;
