import type * as React from "react";
import type {
  ConfigProfileScope,
  PublicConfig,
  RouteUrlPresetKind,
  StudioKeyActivityEvent
} from "../../shared/types.js";
import { profileScopeState } from "./profile-utils.js";
import {
  RouteCredentialFields,
  type RouteUrlSuggestion
} from "./RouteCredentialFields.js";
import type { ConfigFormState } from "./types.js";
import { formWithOAuthAccount } from "./config-form-state.js";
import { ClaudeSceneRoutingPanel } from "./ClaudeSceneRoutingPanel.js";
import { useOAuthAccounts } from "./useOAuthAccounts.js";
import { hasRedactedRouteUrl, normalizeRouteUrl } from "../../shared/route-url.js";

type PublicRouteCredentialConfig =
  | PublicConfig["primary"]
  | PublicConfig["compact"]
  | PublicConfig["claude"]["primary"]
  | PublicConfig["claude"]["compact"];

export function RouteConfigPanel({
  config,
  form,
  onFormChange,
  onManageOAuth,
  keyActivity = [],
  scope = "codex"
}: {
  config: PublicConfig | null;
  form: ConfigFormState;
  onFormChange: React.Dispatch<React.SetStateAction<ConfigFormState>>;
  onManageOAuth: () => void;
  keyActivity?: StudioKeyActivityEvent[];
  scope?: ConfigProfileScope;
}) {
  const oauth = useOAuthAccounts();
  const activity = config ? keyActivity.find((entry) => entry.scope === scope &&
    entry.profile_id === profileScopeState(config, scope).active_profile_id &&
    entry.config_revision === config.revision) : undefined;
  const prefix = scope === "codex" ? "codexPrimary" : "claudePrimary";
  const clearKey = scope === "codex" ? "clearCodexPrimaryApiKey" : "clearClaudePrimaryApiKey";
  const route = scope === "codex" ? config?.primary : config?.claude.primary;
  const label = scope === "codex" ? "Codex" : "Claude";
  const primaryFields = (
    <RouteCredentialFields
      key={`${scope}:${config ? profileScopeState(config, scope).active_profile_id : ""}`}
      title={`${label} 主路由`} badge={label} tone={scope === "codex" ? "primary" : "claude"}
      onManageOAuth={onManageOAuth}
      oauthAccountId={form[`${prefix}OAuthAccountId`]} oauthAccounts={oauth.accounts}
      onOAuthAccountChange={account => onFormChange(previous => formWithOAuthAccount(previous, `${scope}_primary`, account))}
      baseUrlLabel="基础地址" baseUrlHint={scope === "codex"
        ? "填写完整 API 根（如 /v1 或 /v4）；本地 /v1 会被替换。" : "填写主机或供应商前缀；末尾 /v1 会自动避免重复。"}
      apiKeyLabel="访问密钥" apiKeyHint={directApiKeyHint(`${label} 主路由`, route)}
      upstreamProtocol={form[`${prefix}UpstreamProtocol`]}
      baseUrl={form[`${prefix}BaseUrl`]} apiKey={form[`${prefix}ApiKey`]}
      storedApiKey={route?.stored_api_key ?? false} storedApiKeyTail={route?.stored_api_key_tail ?? ""}
      clearApiKey={form[clearKey]}
      routeUrlSuggestions={routeUrlSuggestions(config, `${scope}_primary`)}
      onBaseUrlChange={value => onFormChange(previous => ({
        ...previous, [`${prefix}BaseUrl`]: value, [`${prefix}CredentialPresetId`]: ""
      }))}
      onSuggestionSelect={suggestion => onFormChange(previous => ({
        ...previous,
        [`${prefix}BaseUrl`]: suggestion.baseUrl,
        [`${prefix}CredentialPresetId`]: suggestion.credentialPresetId,
        [`${prefix}ApiKeys`]: suggestion.credentialPresetId && !suggestionMatchesRoute(config, previous, scope, suggestion)
          ? previous[`${prefix}ApiKeys`].filter(entry => entry.apiKey.trim()) : previous[`${prefix}ApiKeys`]
      }))}
      onApiKeyChange={value => onFormChange(previous => ({ ...previous, [`${prefix}ApiKey`]: value, [clearKey]: false }))}
      onUpstreamProtocolChange={value => onFormChange(previous => ({ ...previous, [`${prefix}UpstreamProtocol`]: value }))}
      onToggleClearApiKey={() => onFormChange(previous => ({ ...previous, [`${prefix}ApiKey`]: "", [clearKey]: !previous[clearKey] }))}
      keyPool={form[`${prefix}ApiKeys`]}
      keyActivity={form[`${prefix}BaseUrl`] === route?.base_url &&
        !form[`${prefix}ApiKey`] && !form[clearKey] && !form[`${prefix}CredentialPresetId`] ? activity : undefined}
      credentialPresetId={form[`${prefix}CredentialPresetId`]}
      apiKeyPriority={form[`${prefix}ApiKeyPriority`]}
      onApiKeyPriorityChange={value => onFormChange(previous => ({ ...previous, [`${prefix}ApiKeyPriority`]: value }))}
      keyRotationEnabled={(scope === "claude" || form.autoSchedulePrimaryFailover) && Boolean(config && profileScopeState(config, scope).active_profile_id)}
      keyStrategy={form[`${prefix}KeyStrategy`]} rotationOptOut={form[`${prefix}RotationOptOut`]}
      stickyReserveSeconds={form[`${prefix}StickyReserveSeconds`]}
      modelAccess={form[`${prefix}ModelAccess`]}
      onKeyPoolChange={value => onFormChange(previous => ({ ...previous, [`${prefix}ApiKeys`]: value }))}
      onKeyStrategyChange={value => onFormChange(previous => ({ ...previous, [`${prefix}KeyStrategy`]: value }))}
      onRotationOptOutChange={value => onFormChange(previous => ({ ...previous, [`${prefix}RotationOptOut`]: value }))}
      onStickyReserveChange={value => onFormChange(previous => ({ ...previous, [`${prefix}StickyReserveSeconds`]: value }))}
      onModelAccessChange={value => onFormChange(previous => ({ ...previous, [`${prefix}ModelAccess`]: value }))}
    />
  );
  return (
    <div className="route-config-stack">
      {oauth.error && <p role="alert" className="error-note">{oauth.error} <button className="ghost-button" type="button" onClick={oauth.reload}>重试授权连接</button></p>}
      {scope === "codex" && <div className="route-connection-sections">
        {primaryFields}
        <section className="route-config-stack route-compact-section" aria-label="Codex 压缩策略">
          <div>
            <h3>压缩策略</h3>
            <p>Local/Remote V1 可独立分流；Remote V2 始终使用主路由。</p>
            <div className="toggle-group" role="group" aria-label="Codex 压缩上游模式">
              <button type="button" aria-pressed={form.upstreamMode === "split"} className={form.upstreamMode === "split" ? "is-active" : ""} onClick={() => onFormChange((previous) => ({ ...previous, upstreamMode: "split" }))}>独立分流</button>
              <button type="button" aria-pressed={form.upstreamMode === "primary"} className={form.upstreamMode === "primary" ? "is-active" : ""} onClick={() => onFormChange((previous) => ({ ...previous, upstreamMode: "primary" }))}>复用主路由</button>
            </div>
          </div>
          <details className="route-compact-settings" open={form.upstreamMode === "split"}>
            <summary>独立压缩连接{form.upstreamMode === "primary" && " · 未启用"}</summary>
        <RouteCredentialFields
          title="Codex 压缩路由" badge="压缩" tone="compact"
          onManageOAuth={onManageOAuth}
          oauthAccountId={form.codexCompactOAuthAccountId} oauthAccounts={oauth.accounts}
          onOAuthAccountChange={(account) => onFormChange((previous) => formWithOAuthAccount(previous, "codex_compact", account))}
          baseUrlLabel="基础地址" baseUrlHint={form.upstreamMode === "split" ? "填写完整 API 根；Local/Remote V1 走这里，Remote V2 仍走主路由。" : "Local/Remote V1 复用 Codex 主路由；Remote V2 始终走主路由。"}
          apiKeyLabel="访问密钥" apiKeyHint={directApiKeyHint("Codex 压缩路由", config?.compact ?? null)}
          upstreamProtocol={form.codexCompactUpstreamProtocol}
          baseUrl={form.codexCompactBaseUrl} apiKey={form.codexCompactApiKey}
          storedApiKey={config?.compact.stored_api_key ?? false}
          clearApiKey={form.clearCodexCompactApiKey}
          routeUrlSuggestions={routeUrlSuggestions(config, "codex_compact")}
          credentialPresetId={form.codexCompactCredentialPresetId}
          onBaseUrlChange={(value) => onFormChange((previous) => ({
            ...previous,
            codexCompactBaseUrl: value,
            codexCompactCredentialPresetId: ""
          }))}
          onSuggestionSelect={(suggestion) => onFormChange((previous) => ({
            ...previous,
            codexCompactBaseUrl: suggestion.baseUrl,
            codexCompactCredentialPresetId: suggestion.credentialPresetId
          }))}
          onApiKeyChange={(value) => onFormChange((previous) => ({
            ...previous,
            codexCompactApiKey: value,
            clearCodexCompactApiKey: false
          }))}
          onUpstreamProtocolChange={(codexCompactUpstreamProtocol) => onFormChange((previous) => ({
            ...previous,
            codexCompactUpstreamProtocol
          }))}
          onToggleClearApiKey={() => onFormChange((previous) => ({
            ...previous,
            codexCompactApiKey: "",
            clearCodexCompactApiKey: !previous.clearCodexCompactApiKey
          }))}
          modelAccess={form.codexCompactModelAccess}
          onModelAccessChange={(value) => onFormChange((previous) => ({
            ...previous,
            codexCompactModelAccess: value
          }))}
        />
          </details>
        </section>
      </div>}
      {scope === "claude" && <div className="route-config-stack">
        {primaryFields}
        <p className="field-hint">普通请求、手动 compact 和重连请求统一使用 Claude 主路由。旧备份中的独立压缩字段仍会保留，但不参与请求分流。</p>
        <ClaudeSceneRoutingPanel config={config} form={form} onFormChange={onFormChange} />
      </div>}
      {scope === "codex" && <details className="config-advanced-settings">
        <summary>高级路由策略 · 状态域、旧会话恢复与错误调度</summary>
        <div className="config-row">
          <label className="field" htmlFor="primary-state-domain-id">
            <span className="field-label">Codex 状态域</span>
            <input
              id="primary-state-domain-id"
              value={form.primaryStateDomainId}
              placeholder="留空时按 profile 隔离"
              onChange={(event) => onFormChange((previous) => ({
                ...previous,
                primaryStateDomainId: event.target.value
              }))}
            />
          </label>
          <div className="field">
            <span className="field-label">旧会话切换策略</span>
            <div className="toggle-group" role="group" aria-label="旧会话切换策略">
              {([
                ["off", "关闭"],
                ["recover_on_error", "出错后恢复"]
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  // Selection was carried by the class alone, which is invisible to a
                  // screen reader: all three read as plain buttons with no state.
                  aria-pressed={form.primaryStatePortability === value}
                  className={form.primaryStatePortability === value ? "is-active" : ""}
                  onClick={() => onFormChange((previous) => ({
                    ...previous,
                    primaryStatePortability: value
                  }))}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <section className="auto-schedule-card" aria-labelledby="auto-schedule-title">
          <div className="auto-schedule-copy">
            <span className="profile-item-kicker">主路由保护</span>
            <h3 id="auto-schedule-title">错误自动调度</h3>
            <p>
              开启后，主路由按健康状态与密钥优先级调度。401 / 配额耗尽立即隔离，429 按冷却时间跳过；连续瞬时错误达到阈值后切换，并同步运行时档案。
            </p>
          </div>
          <label className="auto-schedule-switch">
            <input
              type="checkbox"
              checked={form.autoSchedulePrimaryFailover}
              onChange={(event) => onFormChange((previous) => ({
                ...previous,
                autoSchedulePrimaryFailover: event.target.checked
              }))}
            />
            <span className="auto-schedule-track" aria-hidden="true">
              <span className="auto-schedule-thumb" />
            </span>
            <span>{form.autoSchedulePrimaryFailover ? "已开启" : "已关闭"}</span>
          </label>
        </section>
      </details>}
    </div>
  );
}

function directApiKeyHint(
  routeLabelText: string,
  upstream?: PublicRouteCredentialConfig | null
): string {
  if (!upstream) {
    return "保存后会直接写入 compactgate.json。";
  }

  if (upstream.stored_api_key) {
    return "这个槽位已经保存过直填密钥。留空保持现状，输入新值后会直接覆盖。";
  }

  if (upstream.api_key_source === "env") {
    return `当前仍在回退环境变量 ${upstream.active_api_key_env ?? upstream.api_key_env}。留空保持回退，输入新值后会改为直填密钥。`;
  }

  return `当前还没有 ${routeLabelText} 密钥；保存后会直接写入 compactgate.json。`;
}

export function routeUrlSuggestions(
  config: PublicConfig | null,
  kind: RouteUrlPresetKind
): RouteUrlSuggestion[] {
  if (!config) {
    return [];
  }

  const seen = new Set<string>();
  const suggestions: RouteUrlSuggestion[] = [];

  for (const preset of config.route_url_presets) {
    if (preset.kind !== kind) {
      continue;
    }

    const key = hasRedactedRouteUrl(preset.base_url) ? preset.id : normalizeRouteUrl(preset.base_url);
    if (!key || seen.has(key)) {
      continue;
    }

    seen.add(key);
    suggestions.push({
      baseUrl: preset.base_url,
      baseUrlIdentity: preset.base_url_identity,
      credentialPresetId: preset.id,
      apiKeyEnv: preset.api_key_env ?? "",
      storedApiKey: preset.stored_api_key ?? false,
      apiKeyConfigured: preset.api_key_configured ?? false,
      host: preset.host || hostLabel(preset.base_url),
      label: `已保存 ${preset.usage_count} 次`,
      updatedAt: preset.updated_at
    });
  }

  return suggestions;
}

function suggestionMatchesRoute(config: PublicConfig | null, form: ConfigFormState,
  scope: ConfigProfileScope, suggestion: RouteUrlSuggestion): boolean {
  const prefix = scope === "codex" ? "codexPrimary" : "claudePrimary";
  const currentUrl = form[`${prefix}BaseUrl`];
  if (normalizeRouteUrl(currentUrl) !== normalizeRouteUrl(suggestion.baseUrl)) return false;
  if (!hasRedactedRouteUrl(currentUrl)) return true;
  const presetId = form[`${prefix}CredentialPresetId`];
  const saved = presetId ? config?.route_url_presets.find(preset =>
    preset.kind === `${scope}_primary` && preset.id === presetId)
    : scope === "codex" ? config?.primary : config?.claude.primary;
  return Boolean(saved?.base_url_identity && saved.base_url_identity === suggestion.baseUrlIdentity);
}

function hostLabel(value: string | null): string {
  if (!value || !value.trim()) {
    return "默认或未声明";
  }

  try {
    return new URL(value).host;
  } catch {
    return "无效 URL";
  }
}
