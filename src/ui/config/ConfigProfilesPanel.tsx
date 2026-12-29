import type { ConfigProfileScope, PublicConfig } from "../../shared/types.js";
import { ProfileScopeCard } from "./ProfileScopeCard.js";
import { profileMatchesQuery, profileScopeState } from "./profile-utils.js";
import type { ProfileActionState } from "./types.js";

export function ConfigProfilesPanel({
  config,
  profileName,
  profileCreateMode,
  claudeProfileCreateMode,
  onCreateModeChange,
  selectedProfileId,
  profileState,
  profileError,
  claudeProfileName,
  selectedClaudeProfileId,
  claudeProfileState,
  claudeProfileError,
  onProfileNameChange,
  onClaudeProfileNameChange,
  onSelectedProfileChange,
  onSaveProfile,
  onApplyProfile,
  onUpdateProfile,
  onReorderProfiles,
  onDuplicateProfile,
  onCreateProfileForOtherScope,
  onDeleteProfile,
  filterQuery,
  onFilterQueryChange,
  displayScope = "all"
}: {
  config: PublicConfig | null;
  profileName: string;
  profileCreateMode: boolean;
  claudeProfileCreateMode: boolean;
  onCreateModeChange: (scope: ConfigProfileScope, creating: boolean) => void;
  selectedProfileId: string;
  profileState: ProfileActionState;
  profileError: string | null;
  claudeProfileName: string;
  selectedClaudeProfileId: string;
  claudeProfileState: ProfileActionState;
  claudeProfileError: string | null;
  onProfileNameChange: (name: string) => void;
  onClaudeProfileNameChange: (name: string) => void;
  onSelectedProfileChange: (scope: ConfigProfileScope, profileId: string) => void;
  onSaveProfile: (scope: ConfigProfileScope, name?: string) => void | Promise<boolean>;
  onApplyProfile: (scope: ConfigProfileScope, profileId?: string) => void | Promise<void>;
  onUpdateProfile: (scope: ConfigProfileScope, profileId?: string) => Promise<boolean>;
  onReorderProfiles: (scope: ConfigProfileScope, profileIds: string[]) => void | Promise<void>;
  onDuplicateProfile: (scope: ConfigProfileScope, profileId?: string) => void | Promise<unknown>;
  onCreateProfileForOtherScope: (profile: PublicConfig["profiles"][number]) => void;
  onDeleteProfile: (scope: ConfigProfileScope, profileId?: string) => void | Promise<void>;
  filterQuery: string;
  onFilterQueryChange: (query: string) => void;
  displayScope?: ConfigProfileScope | "all";
}) {
  const filterScopes: ConfigProfileScope[] = displayScope === "all" ? ["codex", "claude"] : [displayScope];
  const scopedProfiles = config
    ? filterScopes.flatMap((scope) => profileScopeState(config, scope).profiles)
    : [];
  const trimmedFilterQuery = filterQuery.trim();
  const filterActive = trimmedFilterQuery.length > 0;
  const matchedProfileCount = filterActive
    ? scopedProfiles.filter((profile) => profileMatchesQuery(profile, trimmedFilterQuery)).length
    : scopedProfiles.length;

  return (
    <>
      <div className="profile-filter-bar" role="search" aria-label="查找配置档案">
        <label className="profile-filter-field">
          <span>查找档案</span>
          <input
            className="profile-filter-input"
            type="search"
            value={filterQuery}
            placeholder="名称、Host、模型、协议或 OAuth"
            title="可搜索档案名称、Host、模型、协议、凭据与 OAuth 连接"
            aria-label="查找配置档案"
            onChange={(event) => onFilterQueryChange(event.target.value)}
          />
        </label>
        <span className="profile-filter-count" role="status">
          {filterActive ? `匹配 ${matchedProfileCount} / ${scopedProfiles.length} 个档案` : `共 ${scopedProfiles.length} 个档案`}
        </span>
        {filterQuery.length > 0 && (
          <button
            className="ghost-button profile-filter-clear"
            type="button"
            onClick={() => onFilterQueryChange("")}
          >
            清除查找
          </button>
        )}
      </div>
      <div className="profile-scope-grid">
      <ProfileScopeCard
        scope="codex"
        title="Codex 配置档案"
        description="保存、复制或应用 Codex 主路由与 compact 草稿，不会改动 Claude 档案。"
        emptyTitle="还没有保存的 Codex 档案"
        emptyDescription="填写名称后保存当前 Codex 草稿，就会在这里出现可应用的档案卡片。"
        config={config}
        profileName={profileName}
        createMode={profileCreateMode}
        onCreateModeChange={onCreateModeChange}
        selectedProfileId={selectedProfileId}
        profileState={profileState}
        profileError={profileError}
        onProfileNameChange={onProfileNameChange}
        onSelectedProfileChange={onSelectedProfileChange}
        onSaveProfile={onSaveProfile}
        onApplyProfile={onApplyProfile}
        onUpdateProfile={onUpdateProfile}
        onReorderProfiles={onReorderProfiles}
        onDuplicateProfile={onDuplicateProfile}
        onCreateProfileForOtherScope={onCreateProfileForOtherScope}
        onDeleteProfile={onDeleteProfile}
        filterQuery={filterQuery}
        hidden={displayScope !== "all" && displayScope !== "codex"}
      />
      <ProfileScopeCard
        scope="claude"
        title="Claude 配置档案"
        description="保存、复制或应用 Claude 主路由与模型映射草稿，不会改动 Codex 档案。"
        emptyTitle="还没有保存的 Claude 档案"
        emptyDescription="填写名称后保存当前 Claude 草稿，就会在这里出现可应用的档案卡片。"
        config={config}
        profileName={claudeProfileName}
        createMode={claudeProfileCreateMode}
        onCreateModeChange={onCreateModeChange}
        selectedProfileId={selectedClaudeProfileId}
        profileState={claudeProfileState}
        profileError={claudeProfileError}
        onProfileNameChange={onClaudeProfileNameChange}
        onSelectedProfileChange={onSelectedProfileChange}
        onSaveProfile={onSaveProfile}
        onApplyProfile={onApplyProfile}
        onUpdateProfile={onUpdateProfile}
        onReorderProfiles={onReorderProfiles}
        onDuplicateProfile={onDuplicateProfile}
        onCreateProfileForOtherScope={onCreateProfileForOtherScope}
        onDeleteProfile={onDeleteProfile}
        filterQuery={filterQuery}
        hidden={displayScope !== "all" && displayScope !== "claude"}
      />
      </div>
    </>
  );
}
