import { useEffect, useRef, useState } from "react";
import type { ConfigProfileDiff, ConfigProfileScope, PublicConfig } from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";
import { formatClock } from "../shared/format.js";
import { ConfirmProfileOverwriteDialog } from "./ConfirmProfileOverwriteDialog.js";
import { ConfigDiffView } from "./ConfigDiffView.js";
import { Field } from "./Field.js";
import {
  isProfileActionBusy,
  nextUniqueProfileName,
  profileActionLabel,
  profileItemId,
  profileMatchesQuery,
  profileScopeState,
  profileSummary
} from "./profile-utils.js";
import type { ProfileActionState, ProfileOverwriteCandidate } from "./types.js";
import { useProfileDragReorder } from "./useProfileDragReorder.js";

export function ProfileScopeCard({
  scope,
  title,
  description,
  emptyTitle,
  emptyDescription,
  config,
  profileName,
  createMode,
  onCreateModeChange,
  selectedProfileId,
  profileState,
  profileError,
  onProfileNameChange,
  onSelectedProfileChange,
  onSaveProfile,
  onApplyProfile,
  onUpdateProfile,
  onReorderProfiles,
  onDuplicateProfile,
  onCreateProfileForOtherScope,
  onDeleteProfile,
  filterQuery = "",
  hidden = false
}: {
  scope: ConfigProfileScope;
  title: string;
  description: string;
  emptyTitle: string;
  emptyDescription: string;
  config: PublicConfig | null;
  profileName: string;
  createMode: boolean;
  onCreateModeChange: (scope: ConfigProfileScope, creating: boolean) => void;
  selectedProfileId: string;
  profileState: ProfileActionState;
  profileError: string | null;
  onProfileNameChange: (name: string) => void;
  onSelectedProfileChange: (scope: ConfigProfileScope, profileId: string) => void;
  onSaveProfile: (scope: ConfigProfileScope, name?: string) => void | Promise<boolean>;
  onApplyProfile: (scope: ConfigProfileScope, profileId?: string) => void | Promise<void>;
  onUpdateProfile: (scope: ConfigProfileScope, profileId?: string) => Promise<boolean>;
  onReorderProfiles: (scope: ConfigProfileScope, profileIds: string[]) => void | Promise<void>;
  onDuplicateProfile: (scope: ConfigProfileScope, profileId?: string) => void | Promise<unknown>;
  onCreateProfileForOtherScope: (profile: PublicConfig["profiles"][number]) => void;
  onDeleteProfile: (scope: ConfigProfileScope, profileId?: string) => void | Promise<void>;
  filterQuery?: string;
  hidden?: boolean;
}) {
  const titleId = `${scope}-profile-card-title`;
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const [overwriteCandidate, setOverwriteCandidate] = useState<ProfileOverwriteCandidate | null>(null);
  // The rename path had no collision guard of its own, so it sent the PATCH and
  // surfaced the server's raw English "Profile name already exists."
  const [nameConflict, setNameConflict] = useState<string | null>(null);
  const [profileDiff, setProfileDiff] = useState<
    | { id: string; status: "loading" }
    | { id: string; status: "loaded"; diff: ConfigProfileDiff }
    | { id: string; status: "error"; error: string }
    | null
  >(null);
  const [diffBaseProfileId, setDiffBaseProfileId] = useState("");
  const profileDiffRequest = useRef(0);
  useEffect(() => {
    profileDiffRequest.current += 1;
    setProfileDiff(null);
  }, [config?.revision]);
  useEffect(() => {
    setNameConflict(null);
  }, [selectedProfileId]);
  useEffect(() => {
    setNameConflict(null);
  }, [profileName]);
  const scopeState = config ? profileScopeState(config, scope) : { profiles: [], active_profile_id: null };
  const profiles = scopeState.profiles;
  const diffBaseProfile = profiles.find((profile) => profile.id === diffBaseProfileId) ?? null;
  useEffect(() => {
    if (diffBaseProfileId && !profiles.some((profile) => profile.id === diffBaseProfileId)) {
      setDiffBaseProfileId("");
      profileDiffRequest.current += 1;
      setProfileDiff(null);
    }
  }, [diffBaseProfileId, profiles]);
  const trimmedFilterQuery = filterQuery.trim();
  const filterActive = trimmedFilterQuery.length > 0;
  const visibleProfiles = filterActive
    ? profiles.filter((profile) => profileMatchesQuery(profile, trimmedFilterQuery))
    : profiles;
  const activeProfile = profiles.find((profile) => profile.id === scopeState.active_profile_id) ?? null;
  const selectedProfile = profiles.find((profile) => profile.id === selectedProfileId) ?? null;
  const scopeLabel = scope === "codex" ? "Codex" : "Claude";
  const destinationScopeLabel = scope === "codex" ? "Claude" : "Codex";
  const trimmedProfileName = profileName.trim();
  const selectedNameChanged = Boolean(selectedProfile && trimmedProfileName !== selectedProfile.name);
  const saveWillApply = Boolean(!createMode && selectedProfile?.id === activeProfile?.id);
  const saveButtonText = profileState === "saving" || profileState === "updating"
    ? saveWillApply ? "正在保存并应用..." : "正在保存档案..."
    : createMode
      ? `保存当前 ${scopeLabel} 草稿为新档案`
      : selectedNameChanged
        ? saveWillApply
          ? `重命名并应用当前 ${scopeLabel} 档案`
          : `重命名并保存 ${scopeLabel} 档案`
        : saveWillApply
          ? `保存并应用当前 ${scopeLabel} 草稿`
          : selectedProfile
            ? `保存到档案「${selectedProfile.name}」`
            : `保存当前 ${scopeLabel} 草稿为新档案`;
  const profileNameHint = !config
    ? "配置尚未加载，加载成功后才能保存档案。"
    : createMode
    ? "正在新建档案，输入新名称后保存；不会自动切换当前运行时。"
    : selectedNameChanged
      ? saveWillApply
        ? "保存后会重命名当前档案，并立即应用当前草稿。"
        : "保存后会重命名并更新选中的档案，不切换当前运行时。"
      : saveWillApply
        ? "保存后会更新当前运行时档案，并立即应用当前草稿。"
        : selectedProfile
          ? "保存后只更新当前选中的档案，不切换当前运行时。"
          : "填写名称会创建新档案，不会自动切换当前运行时。";
  const profileBusy = isProfileActionBusy(profileState);

  function handleToggleCreateMode() {
    if (createMode) {
      onCreateModeChange(scope, false);
      onProfileNameChange(selectedProfile?.name ?? "");
      return;
    }

    onCreateModeChange(scope, true);
    onProfileNameChange("");
    nameInputRef.current?.focus();
  }

  async function handleSaveClick() {
    const trimmedName = profileName.trim();
    const named = trimmedName
      ? profiles.find((profile) => profile.name === trimmedName) ?? null
      : null;
    setNameConflict(null);
    if (!createMode && selectedProfile) {
      if (selectedNameChanged && named && named.id !== selectedProfile.id) {
        setNameConflict(`已存在名为「${trimmedName}」的档案。请改用其他名称，或先选中那个档案再保存。`);
        return;
      }
      await onUpdateProfile(scope, selectedProfile.id);
      return;
    }

    if (named) {
      setOverwriteCandidate({
        scope,
        profile: named,
        willApply: named.id === scopeState.active_profile_id,
        // Pin both the target ID and the draft action/revision the operator saw.
        confirm: () => onUpdateProfile(scope, named.id),
        suggestedName: nextUniqueProfileName(trimmedName, profiles.map((profile) => profile.name))
      });
      return;
    }

    await onSaveProfile(scope);
  }

  async function handleOverwriteConfirm(candidate: ProfileOverwriteCandidate): Promise<boolean> {
    if (await candidate.confirm()) {
      setOverwriteCandidate(null);
      return true;
    }
    return false;
  }

  async function loadProfileDiff(profileId: string, baseId = diffBaseProfileId) {
    const request = ++profileDiffRequest.current;
    setProfileDiff({ id: profileId, status: "loading" });
    const query = new URLSearchParams({ scope, profile_id: profileId });
    if (baseId) query.set("base_profile_id", baseId);
    try {
      const diff = await api<ConfigProfileDiff>(`/api/config/profiles/diff?${query.toString()}`);
      if (request === profileDiffRequest.current) {
        setProfileDiff({ id: profileId, status: "loaded", diff });
      }
    } catch (error) {
      if (request === profileDiffRequest.current) {
        setProfileDiff({ id: profileId, status: "error", error: errorSummary(error) });
      }
    }
  }

  function changeDiffBaseProfile(baseId: string) {
    setDiffBaseProfileId(baseId);
    if (profileDiff?.id) {
      void loadProfileDiff(profileDiff.id, baseId);
    } else {
      profileDiffRequest.current += 1;
      setProfileDiff(null);
    }
  }

  function toggleProfileDiff(profileId: string) {
    if (profileDiff?.id === profileId) {
      profileDiffRequest.current += 1;
      setProfileDiff(null);
      return;
    }
    void loadProfileDiff(profileId);
  }

  async function handleSaveAsNewConfirm(name: string): Promise<boolean> {
    const ok = await onSaveProfile(scope, name);
    if (ok !== false) {
      setOverwriteCandidate(null);
      return true;
    }
    return false;
  }
  const canReorderProfiles = profiles.length > 1 && !profileBusy && !filterActive;
  const {
    draggedProfileId,
    dropTarget,
    handleProfileDragLeave,
    handleProfileDragOver,
    handleProfileDragStart,
    handleProfileDrop,
    handleProfileListDragLeave,
    handleProfileListDragOver,
    profileListRef,
    resetDragState
  } = useProfileDragReorder({
    canReorderProfiles,
    onReorderProfiles: (profileIds) => onReorderProfiles(scope, profileIds),
    profiles
  });

  return (
    <section className={`profile-card profile-card-${scope}`} aria-labelledby={titleId} hidden={hidden}>
      <div className="profile-card-copy">
        <h3 id={titleId}>{title}</h3>
        <p>{description}</p>
      </div>

      <div className="profile-card-status" aria-live="polite">
        <span>当前 {scopeLabel} 运行时档案：<strong>{activeProfile?.name ?? "未绑定档案"}</strong></span>
        <span>已保存：<strong>{profiles.length}</strong></span>
        {filterActive && <span>匹配：<strong>{visibleProfiles.length}</strong></span>}
        <span>{profileActionLabel(profileState)}</span>
      </div>

      <div className="profile-card-controls">
        <Field label={`${scopeLabel} 档案名称`} hint={profileNameHint}>
          <input
            ref={nameInputRef}
            id={`${scope}-profile-name`}
            aria-label={`${scopeLabel} 档案名称`}
            value={profileName}
            onChange={(event) => onProfileNameChange(event.target.value)}
            placeholder="选择档案后可在这里改名"
          />
        </Field>

        <div className="profile-control-row">
          <button
            className="ghost-button profile-save-button"
            type="button"
            disabled={profileBusy || !config}
            title={
              createMode
                ? "创建新档案；不会自动切换当前运行时。"
                : selectedNameChanged
                  ? saveWillApply
                    ? "重命名当前档案，保存当前草稿并立即更新运行时。"
                    : "重命名并更新选中的档案；不会切换当前运行时。"
                  : saveWillApply
                    ? "保存当前草稿到当前运行时档案，并立即更新运行时。"
                    : selectedProfile
                      ? "保存当前草稿到选中的档案；不会切换当前运行时。"
                      : "创建新档案；不会自动切换当前运行时。"
            }
            onClick={() => void handleSaveClick()}
          >
            {saveButtonText}
          </button>
          <button
            className="ghost-button profile-new-button"
            type="button"
            disabled={profileBusy}
            title={createMode ? "退出新建，回到当前选中的档案。" : "清空名称并开始创建新档案。"}
            onClick={handleToggleCreateMode}
          >
            {createMode ? "取消新建" : "+ 新建档案"}
          </button>
        </div>
      </div>

      {profiles.length > 1 && (
        <div className="profile-diff-base">
          <label>
            <span>对比基准</span>
            <select
              className="input"
              aria-label={`${scopeLabel} 档案对比基准`}
              value={diffBaseProfileId}
              onChange={(event) => changeDiffBaseProfile(event.target.value)}
            >
              <option value="">当前运行时配置</option>
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>{profile.name}</option>
              ))}
            </select>
          </label>
          <span className="profile-diff-base-hint">档案“对比”会显示相对所选基准的有效配置差异。</span>
        </div>
      )}

      {profiles.length === 0 ? (
        <div className="profile-empty-card">
          <strong>{emptyTitle}</strong>
          <span>{emptyDescription}</span>
        </div>
      ) : visibleProfiles.length === 0 ? (
        <div className="profile-empty-card profile-filter-empty">
          <strong>没有匹配的档案</strong>
          <span>没有档案匹配「{trimmedFilterQuery}」。试试更短的关键词，或清除上方查找。</span>
        </div>
      ) : (
        <div
          ref={profileListRef}
          className={`profile-list${draggedProfileId ? " is-reordering" : ""}`}
          aria-label={`已保存 ${scopeLabel} 配置档案`}
          onDragOver={handleProfileListDragOver}
          onDragLeave={handleProfileListDragLeave}
        >
          {visibleProfiles.map((profile) => {
            const isActive = profile.id === scopeState.active_profile_id;
            const isSelected = profile.id === selectedProfileId;
            const updateLabel = isActive ? "保存并应用" : "保存档案";
            const busyUpdateLabel = isActive ? "应用中..." : "保存中...";
            const cardClassName = [
              "profile-item",
              isActive ? "is-active" : "",
              isSelected ? "is-selected" : "",
              draggedProfileId === profile.id ? "is-dragging" : "",
              dropTarget?.profileId === profile.id ? `is-drop-${dropTarget.position}` : ""
            ].filter(Boolean).join(" ");

            return (
              <article
                key={profile.id}
                id={profileItemId(scope, profile.id)}
                tabIndex={-1}
                aria-label={`${scopeLabel} 档案 ${profile.name}`}
                className={cardClassName}
                onDragOver={(event) => handleProfileDragOver(event, profile.id)}
                onDragLeave={(event) => handleProfileDragLeave(event, profile.id)}
                onDrop={(event) => handleProfileDrop(event, profile.id)}
              >
                {/*
                  Order is not decoration — it is the failover sequence — and drag
                  was the only way to change it, so `tabIndex={-1}` put it out of
                  reach entirely for anyone not using a mouse. The arrow keys drive
                  the same reorder the drop handler does.
                */}
                <button
                  className="profile-item-handle"
                  type="button"
                  draggable={canReorderProfiles}
                  disabled={!canReorderProfiles}
                  aria-label={`拖动或用方向键排序 ${profile.name}`}
                  title={filterActive ? "清除档案查找后可调整顺序" : "拖动排序，或用 ↑ ↓ 移动"}
                  onDragStart={(event) => handleProfileDragStart(event, profile.id)}
                  onDragEnd={resetDragState}
                  onKeyDown={(event) => {
                    const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                    if (!canReorderProfiles || delta === 0) {
                      return;
                    }
                    const order = profiles.map((item) => item.id);
                    const from = order.indexOf(profile.id);
                    const to = from + delta;
                    if (from === -1 || to < 0 || to >= order.length) {
                      return;
                    }
                    event.preventDefault();
                    order.splice(to, 0, ...order.splice(from, 1));
                    void onReorderProfiles(scope, order);
                  }}
                >
                  <span aria-hidden="true">≡</span>
                </button>
                <button
                  className="profile-item-main"
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => onSelectedProfileChange(scope, profile.id)}
                >
                  <span className="profile-item-icon" aria-hidden="true">
                    {profile.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="profile-item-copy">
                    <span className="profile-item-kicker">
                      {isActive ? "当前运行时" : isSelected ? "已选中" : "可选档案"}
                      {isActive && isSelected && " · 已选中"}
                    </span>
                    <strong>{profile.name}</strong>
                    <small className="profile-item-summary">{profileSummary(profile).map((item) => <span key={item}>{item}</span>)}</small>
                    {(profile.oauth_account_id || profile.compact_oauth_account_id) && <small>OAuth 连接</small>}
                    <span>更新于 {formatClock(profile.updated_at)}</span>
                  </span>
                </button>

                <div className="profile-item-actions">
                  <button
                    className="solid-button profile-apply-button"
                    type="button"
                    disabled={profileBusy || isActive}
                    data-active-disabled={isActive ? "true" : undefined}
                    title="把这个已保存档案加载到当前运行时；不会保存当前草稿。"
                    onClick={() => {
                      onSelectedProfileChange(scope, profile.id);
                      void onApplyProfile(scope, profile.id);
                    }}
                  >
                    {profileState === "applying" && isSelected ? "应用中..." : "应用"}
                  </button>
                  <button
                    className="ghost-button profile-diff-button"
                    type="button"
                    disabled={profileBusy}
                    aria-expanded={profileDiff?.id === profile.id}
                    title={`对比此档案与${diffBaseProfile ? `档案「${diffBaseProfile.name}」` : "当前已保存运行时配置"}；不会应用档案。`}
                    onClick={() => toggleProfileDiff(profile.id)}
                  >
                    {profileDiff?.id === profile.id && profileDiff.status === "loading"
                      ? "对比中..."
                      : profileDiff?.id === profile.id
                        ? "收起对比"
                        : "对比"}
                  </button>
                  <details className="profile-item-more">
                    <summary title={`更多 ${profile.name} 档案操作`}>更多</summary>
                    <div className="profile-secondary-actions">
                      <button
                        className="ghost-button"
                        type="button"
                        disabled={profileBusy}
                        title={
                          isActive
                            ? "保存当前草稿到这个档案，并立即更新运行时。"
                            : "保存当前草稿到这个档案；不会切换当前运行时。"
                        }
                        onClick={() => {
                          onSelectedProfileChange(scope, profile.id);
                          void onUpdateProfile(scope, profile.id);
                        }}
                      >
                        {profileState === "updating" && isSelected ? busyUpdateLabel : updateLabel}
                      </button>
                      <button
                        className="ghost-button"
                        type="button"
                        disabled={profileBusy}
                        title={profile.oauth_account_id || profile.compact_oauth_account_id
                          ? `用这组 OAuth 连接创建 ${destinationScopeLabel} 档案；模型设置采用目标端默认值。`
                          : `用这组 URL、上游协议和压缩模式创建 ${destinationScopeLabel} 档案；目标端专属设置及凭据保持不变。`}
                        onClick={() => onCreateProfileForOtherScope(profile)}
                      >
                        创建为 {destinationScopeLabel} 档案
                      </button>
                      <button
                        className="ghost-button"
                        type="button"
                        disabled={profileBusy}
                        onClick={() => void onDuplicateProfile(scope, profile.id)}
                      >
                        {profileState === "duplicating" && isSelected ? "复制中..." : "复制档案"}
                      </button>
                      <button
                        className="ghost-button profile-danger-button"
                        type="button"
                        disabled={profileBusy}
                        onClick={() => {
                          onSelectedProfileChange(scope, profile.id);
                          void onDeleteProfile(scope, profile.id);
                        }}
                      >
                        {profileState === "deleting" && isSelected ? "删除中..." : "删除"}
                      </button>
                    </div>
                  </details>
                </div>
                {profileDiff?.id === profile.id && (
                  <div className="profile-item-diff config-backup-diff" aria-live="polite">
                    {profileDiff.status === "loading" ? (
                      <p className="config-backup-diff-status" role="status">
                        {diffBaseProfile ? `正在对比档案「${diffBaseProfile.name}」…` : "正在对比当前运行时配置…"}
                      </p>
                    ) : profileDiff.status === "error" ? (
                      <div className="error-banner" role="alert">
                        <span>档案对比失败：{profileDiff.error}</span>
                        <button type="button" className="btn btn-sm" onClick={() => void loadProfileDiff(profile.id)}>
                          重试
                        </button>
                      </div>
                    ) : (
                      <ConfigDiffView
                        changes={profileDiff.diff.changes}
                        truncated={profileDiff.diff.truncated}
                        heading={diffBaseProfile ? `与档案「${diffBaseProfile.name}」的差异` : undefined}
                        beforeLabel={diffBaseProfile ? "基准档案" : undefined}
                        emptyText={diffBaseProfile
                          ? `与档案「${diffBaseProfile.name}」的有效配置一致。`
                          : "这份档案与当前运行时配置一致。"}
                        afterLabel="档案"
                        afterNote="应用后使用档案值"
                      />
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/*
        Both messages sat outside the status region, so neither was ever
        announced — including the name collision, which is the one the user most
        needs to hear before retrying. The wrapper is always rendered: a live region
        has to exist before its content changes, or the first message is missed.
      */}
      <div role="alert">
        {nameConflict && <p className="error-note">{nameConflict}</p>}
        {profileError && <p className="error-note">{profileError}</p>}
      </div>

      {overwriteCandidate && (
        <ConfirmProfileOverwriteDialog
          scope={overwriteCandidate.scope}
          profile={overwriteCandidate.profile}
          willApply={overwriteCandidate.willApply}
          suggestedName={overwriteCandidate.suggestedName}
          existingNames={profiles.map((profile) => profile.name)}
          error={profileError}
          onCancel={() => setOverwriteCandidate(null)}
          onOverwrite={() => handleOverwriteConfirm(overwriteCandidate)}
          onSaveAsNew={(name) => handleSaveAsNewConfirm(name)}
        />
      )}
    </section>
  );
}
