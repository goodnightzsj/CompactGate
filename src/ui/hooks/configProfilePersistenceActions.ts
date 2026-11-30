import type { Dispatch, SetStateAction } from "react";
import type { ConfigProfileScope, PublicConfig, PublicConfigProfile } from "../../shared/types.js";
import {
  formAfterScopedProfileChange,
  formToProfilePatch
} from "../config/config-form-state.js";
import { profileScopeState } from "../config/profile-utils.js";
import type { ConfigFormState, SaveState } from "../config/types.js";
import { api, errorSummary } from "../shared/api.js";
import type { ScopedProfileAccessors } from "./useScopedProfileControls.js";

export function createConfigProfilePersistenceActions({
  config,
  form,
  formRevision,
  setConfig,
  trackDraftWrite,
  applyProfileConfig,
  refreshHealthAfterWrite,
  setSaveError,
  setSaveState,
  scopedProfileAccessors
}: {
  config: PublicConfig | null;
  form: ConfigFormState;
  formRevision: string | null;
  setConfig: (config: PublicConfig, form?: SetStateAction<ConfigFormState>) => Promise<void>;
  trackDraftWrite: <T>(write: () => Promise<T>) => Promise<T>;
  applyProfileConfig: (config: PublicConfig, scope: ConfigProfileScope) => Promise<void>;
  refreshHealthAfterWrite: () => Promise<void>;
  setSaveError: Dispatch<SetStateAction<string | null>>;
  setSaveState: Dispatch<SetStateAction<SaveState>>;
  scopedProfileAccessors: (scope: ConfigProfileScope) => ScopedProfileAccessors;
}) {
  function writeProfile(scope: ConfigProfileScope, method: "POST" | "PATCH", fields: { name?: string; profile_id?: string },
    findSaved: (profiles: PublicConfigProfile[]) => PublicConfigProfile | undefined) {
    return trackDraftWrite(async () => {
      if (!config || !formRevision) throw new Error("配置尚未加载，请重试加载后再保存档案。");
      const result = await api<PublicConfig>("/api/config/profiles", {
        method, body: JSON.stringify({ ...fields, scope, revision: formRevision, config: formToProfilePatch(form, scope) })
      });
      const { profiles, active_profile_id: activeId } = profileScopeState(result, scope);
      const profile = findSaved(profiles);
      const active = Boolean(activeId && activeId === (fields.profile_id ?? profile?.id));
      // The write has landed. Rebuild only its active scope before the independent health probe.
      await setConfig(result, active ? current => formAfterScopedProfileChange(current, result, scope, form) : undefined);
      return { profile, activeId, active };
    });
  }

  async function saveConfigProfile(
    scope: ConfigProfileScope = "codex",
    nameOverride?: string
  ): Promise<boolean> {
    const accessors = scopedProfileAccessors(scope);
    const submittedName = { name: accessors.name, selectedId: accessors.selectedId, selectionRevision: accessors.selectionRevision };
    const trimmedName = (nameOverride ?? accessors.name).trim();
    if (!trimmedName) {
      accessors.setState("error");
      accessors.setError("请先填写配置档案名称。");
      return false;
    }

    accessors.setState("saving");
    accessors.setError(null);

    try {
      const { profile: savedProfile, active: savedProfileIsActive, activeId } = await writeProfile(
        scope, "POST", { name: trimmedName }, profiles => [...profiles].reverse().find(profile => profile.name === trimmedName));
      if (savedProfileIsActive) {
        setSaveError(null);
        setSaveState("saved");
        window.setTimeout(
          () => setSaveState((current) => current === "saved" ? "idle" : current),
          1600
        );
      }
      accessors.commitSavedName(submittedName, savedProfile?.id ?? activeId ?? "", savedProfile?.name ?? trimmedName);
      accessors.setState("saved");
      window.setTimeout(
        () => accessors.setState((current) => current === "saved" ? "idle" : current),
        1600
      );
      if (savedProfileIsActive) await refreshHealthAfterWrite();
      return true;
    } catch (error) {
      accessors.setState("error");
      accessors.setError(errorSummary(error));
      return false;
    }
  }

  async function applySelectedProfile(scope: ConfigProfileScope = "codex", profileId?: string) {
    const accessors = scopedProfileAccessors(scope);
    const targetProfileId = profileId ?? accessors.selectedId;
    if (!targetProfileId) {
      accessors.setState("error");
      accessors.setError("请先选择一个已保存的配置档案。");
      return;
    }

    accessors.setState("applying");
    accessors.setError(null);

    try {
      await trackDraftWrite(async () => {
        const nextConfig = await api<PublicConfig>("/api/config/profiles/apply", {
          method: "POST", body: JSON.stringify({ scope, profile_id: targetProfileId })
        });
        await applyProfileConfig(nextConfig, scope);
      });
      // The click already selected the target; keep later selection and rename edits.
      setSaveError(null);
      setSaveState("saved");
      accessors.setState("applied");
      // Each reset only clears the badge this call set, so a timer from an earlier
      // action cannot land mid-flight on the next one and drop its spinner.
      window.setTimeout(() => {
        setSaveState((current) => current === "saved" ? "idle" : current);
        accessors.setState((current) => current === "applied" ? "idle" : current);
      }, 1600);
      await refreshHealthAfterWrite();
    } catch (error) {
      accessors.setState("error");
      accessors.setError(errorSummary(error));
    }
  }

  async function updateSelectedProfile(scope: ConfigProfileScope = "codex", profileId?: string): Promise<boolean> {
    const accessors = scopedProfileAccessors(scope);
    const targetProfileId = profileId ?? accessors.selectedId;
    if (!targetProfileId) {
      accessors.setState("error");
      accessors.setError("请先选择一个已保存的配置档案。");
      return false;
    }

    const scopeState = config ? profileScopeState(config, scope) : null;
    const currentProfile = scopeState?.profiles.find((profile) => profile.id === targetProfileId) ?? null;
    const renamingSelected = !accessors.createMode && targetProfileId === accessors.selectedId;
    const trimmedName = renamingSelected ? accessors.name.trim() : currentProfile?.name ?? "";
    // Selecting an existing card exits creation in the same click, before React renders.
    const submittedName = { name: accessors.createMode ? trimmedName : accessors.name,
      selectedId: accessors.selectedId, selectionRevision: accessors.selectionRevision };
    if (renamingSelected && !trimmedName) {
      accessors.setState("error");
      accessors.setError("请先填写配置档案名称。");
      return false;
    }

    accessors.setState("updating");
    accessors.setError(null);

    try {
      const { profile, active: profileIsActive } = await writeProfile(scope, "PATCH",
        { profile_id: targetProfileId, ...(trimmedName ? { name: trimmedName } : {}) },
        profiles => profiles.find(profile => profile.id === targetProfileId));
      if (profileIsActive) {
        setSaveError(null);
        setSaveState("saved");
        window.setTimeout(
          () => setSaveState((current) => current === "saved" ? "idle" : current),
          1600
        );
      }
      accessors.commitSavedName(submittedName, targetProfileId, profile?.name ?? trimmedName);
      accessors.setState("updated");
      window.setTimeout(
        () => accessors.setState((current) => current === "updated" ? "idle" : current),
        1600
      );
      if (profileIsActive) await refreshHealthAfterWrite();
      return true;
    } catch (error) {
      const message = errorSummary(error);
      accessors.setState("error");
      accessors.setError(/superseded revision/i.test(message)
        ? "配置已更新，档案未写入。请核对最新档案后重新确认保存。"
        : message);
      return false;
    }
  }

  return {
    applySelectedProfile,
    saveConfigProfile,
    updateSelectedProfile
  };
}
