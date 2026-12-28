import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { WebSearchFallbackTrigger } from "../../shared/types.js";
import { webSearchFallbackTriggerLabel } from "../../shared/web-search-fallback.js";
import { api } from "../shared/api.js";
import type {
  ConfigFormState,
  WebSearchFallbackEndpointFormState,
  WebSearchFallbackFormState
} from "./types.js";

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const TRIGGER_OPTIONS: ReadonlyArray<{
  value: WebSearchFallbackTrigger;
  label: string;
  hint: string;
}> = [
  {
    value: "unsupported",
    label: "仅原生不支持时回退（默认）",
    hint: "上游明确返回不支持 web_search 时才改用 MCP，并在本档案内记住该连接。"
  },
  {
    value: "search_failure",
    label: "原生搜索失败也回退",
    hint: "除 401 / 402 / 403 / 429 外的原生失败都会改用 MCP；这类失败不写入不支持记忆。"
  },
  {
    value: "always",
    label: "始终使用 MCP 搜索",
    hint: "跳过原生搜索探测，每次搜索都直接走 MCP。"
  }
];

const ENDPOINTS: ReadonlyArray<{
  provider: "mysearch" | "tavily";
  title: string;
  role: string;
  urlPlaceholder: string;
  envPlaceholder: string;
  toolPlaceholder: string;
  hint: string;
}> = [
  {
    provider: "mysearch",
    title: "MySearch",
    role: "主用",
    urlPlaceholder: "http://127.0.0.1:8765/mcp",
    envPlaceholder: "MYSEARCH_TOKEN",
    toolPlaceholder: "search",
    hint: "每次搜索先尝试 MySearch。地址须为 Streamable HTTP MCP 端点。"
  },
  {
    provider: "tavily",
    title: "Tavily",
    role: "失败回退",
    urlPlaceholder: "https://mcp.tavily.com/mcp/",
    envPlaceholder: "TAVILY_API_KEY",
    toolPlaceholder: "tavily_search",
    hint: "仅当 MySearch 未配置或调用失败时使用。"
  }
];

export function SearchFallbackPanel({
  form,
  onFormChange,
  onOpenLogs
}: {
  form: ConfigFormState;
  onFormChange: Dispatch<SetStateAction<ConfigFormState>>;
  onOpenLogs?: () => void;
}) {
  const fallback = form.webSearchFallback;
  const activeTrigger = TRIGGER_OPTIONS.find((option) => option.value === fallback.onError) ?? TRIGGER_OPTIONS[0];
  const configured = Boolean(fallback.mysearch.url.trim() || fallback.tavily.url.trim());
  const [presence, setPresence] = useState<Record<string, boolean> | null>(null);
  const envKey = fallback.enabled
    ? [...new Set([fallback.mysearch.authorizationEnv.trim(), fallback.tavily.authorizationEnv.trim()]
        .filter((name) => ENV_NAME_PATTERN.test(name)))].sort().join(",")
    : "";
  // Readiness only: the server answers whether each named env var is set, never its value.
  useEffect(() => {
    if (!envKey) {
      setPresence(null);
      return;
    }
    const controller = new AbortController();
    api<{ presence: Record<string, boolean> }>(`/api/config/env-presence?names=${encodeURIComponent(envKey)}`, {
      signal: controller.signal
    }).then((result) => {
      if (!controller.signal.aborted) setPresence(result.presence);
    }).catch(() => {
      if (!controller.signal.aborted) setPresence(null);
    });
    return () => controller.abort();
  }, [envKey]);
  const update = (patch: Partial<WebSearchFallbackFormState>) => {
    onFormChange((previous) => ({ ...previous, webSearchFallback: { ...previous.webSearchFallback, ...patch } }));
  };
  const updateEndpoint = (
    provider: "mysearch" | "tavily",
    patch: Partial<WebSearchFallbackEndpointFormState>
  ) => {
    onFormChange((previous) => ({
      ...previous,
      webSearchFallback: {
        ...previous.webSearchFallback,
        [provider]: { ...previous.webSearchFallback[provider], ...patch }
      }
    }));
  };
  const title = !fallback.enabled
    ? "搜索回退未启用"
    : configured ? "原生搜索失败时由 MCP 接管" : "已启用，但还没有填写端点";
  // A disabled draft saves `null`; keep its stashed fields out of the summary.
  const summary = fallback.enabled
    ? {
        trigger: webSearchFallbackTriggerLabel(fallback.onError),
        endpoints: endpointSummary(fallback),
        limit: fallback.maxSearches === "" ? "默认 4" : `每请求 ${fallback.maxSearches}`
      }
    : { trigger: "—", endpoints: "—", limit: "—" };

  return (
    <div className="search-fallback-panel">
      <section className="search-fallback-intro" aria-labelledby="search-fallback-title">
        <div>
          <span className="profile-item-kicker">搜索回退草稿 · 保存后生效</span>
          <h3 id="search-fallback-title">{title}</h3>
          <p>
            Codex Responses 与 Claude Messages 的普通搜索在触发策略命中时，改由 MySearch / Tavily MCP 执行并由同一模型续答。
            这里只保存环境变量名；Bearer 令牌由 CompactGate 进程环境读取，不会写入配置或公开接口。
          </p>
        </div>
        <div className="search-fallback-summary" aria-label="当前草稿搜索回退状态">
          <span>状态<strong>{fallback.enabled ? "已启用" : "未启用"}</strong></span>
          <span>策略<strong>{summary.trigger}</strong></span>
          <span>端点<strong>{summary.endpoints}</strong></span>
          <span>搜索上限<strong>{summary.limit}</strong></span>
        </div>
      </section>

      <section className="search-fallback-section" aria-labelledby="search-fallback-policy-title">
        <label className="search-fallback-toggle" htmlFor="web-search-fallback-enabled">
          <input
            id="web-search-fallback-enabled"
            type="checkbox"
            checked={fallback.enabled}
            onChange={(event) => update({ enabled: event.target.checked })}
          />
          <span>
            <strong id="search-fallback-policy-title">启用搜索回退</strong>
            <small>关闭并保存会移除 web_search_fallback 配置，原生搜索行为保持不变。</small>
          </span>
        </label>
        {fallback.enabled && !configured && (
          <p className="search-fallback-warning" role="status">
            至少填写一个 MCP 端点 URL 后才能保存启用。
          </p>
        )}
        <div className="search-fallback-policy">
          <label className="field" htmlFor="web-search-fallback-on-error">
            <span>触发策略</span>
            <select
              id="web-search-fallback-on-error"
              className="input"
              value={fallback.onError}
              disabled={!fallback.enabled}
              onChange={(event) => update({ onError: event.target.value as WebSearchFallbackTrigger })}
            >
              {TRIGGER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
            <small>{activeTrigger.hint}</small>
          </label>
          <label className="field" htmlFor="web-search-fallback-max-searches">
            <span>单次请求 MCP 搜索上限</span>
            <input
              id="web-search-fallback-max-searches"
              type="number"
              min="1"
              max="16"
              step="1"
              disabled={!fallback.enabled}
              value={fallback.maxSearches}
              onChange={(event) => update({
                maxSearches: event.target.value === "" ? "" : Number(event.target.value)
              })}
            />
            <small>1–16 的整数，默认 4；同时受客户端工具 max_uses 约束，取较小值。</small>
          </label>
        </div>
      </section>

      <section className="search-fallback-section" aria-label="MCP 提供方">
        <div className="search-fallback-endpoints">
          {ENDPOINTS.map((endpoint) => (
            <fieldset key={endpoint.provider} className="search-fallback-endpoint">
              <legend>
                {endpoint.title}
                <span className="search-fallback-role">{endpoint.role}</span>
              </legend>
              <div className="search-fallback-endpoint-grid">
                <label className="field search-fallback-url-field" htmlFor={`web-search-fallback-${endpoint.provider}-url`}>
                  <span>MCP 端点 URL</span>
                  <input
                    id={`web-search-fallback-${endpoint.provider}-url`}
                    type="url"
                    inputMode="url"
                    spellCheck={false}
                    placeholder={endpoint.urlPlaceholder}
                    disabled={!fallback.enabled}
                    value={fallback[endpoint.provider].url}
                    onChange={(event) => updateEndpoint(endpoint.provider, { url: event.target.value })}
                  />
                </label>
                <label className="field" htmlFor={`web-search-fallback-${endpoint.provider}-env`}>
                  <span className="search-fallback-field-head">
                    <span>授权环境变量</span>
                    <EnvStatusBadge
                      status={envStatus(fallback[endpoint.provider].authorizationEnv, fallback.enabled, presence)}
                    />
                  </span>
                  <input
                    id={`web-search-fallback-${endpoint.provider}-env`}
                    type="text"
                    spellCheck={false}
                    placeholder={endpoint.envPlaceholder}
                    disabled={!fallback.enabled}
                    value={fallback[endpoint.provider].authorizationEnv}
                    onChange={(event) => updateEndpoint(endpoint.provider, { authorizationEnv: event.target.value })}
                  />
                </label>
                <label className="field" htmlFor={`web-search-fallback-${endpoint.provider}-tool`}>
                  <span>工具名</span>
                  <input
                    id={`web-search-fallback-${endpoint.provider}-tool`}
                    type="text"
                    spellCheck={false}
                    placeholder={endpoint.toolPlaceholder}
                    disabled={!fallback.enabled}
                    value={fallback[endpoint.provider].toolName}
                    onChange={(event) => updateEndpoint(endpoint.provider, { toolName: event.target.value })}
                  />
                </label>
              </div>
              <p>{endpoint.hint} URL 留空表示不使用该提供方；URL 不能内嵌凭据、query 或 fragment。</p>
            </fieldset>
          ))}
        </div>
        <p className="search-fallback-note">
          请求按 MySearch → Tavily 顺序尝试，握手失败、工具报错或超时都会进入下一家。
          保存后，日志详情与“搜索回退”统计会记录每次回退的原因与结果；健康页显示环境变量是否已设置与已记住的不支持连接。
        </p>
      </section>

      {onOpenLogs && (
        <section className="search-fallback-section search-fallback-links" aria-label="搜索回退日志">
          <div>
            <strong>查看实际回退记录</strong>
            <p>打开日志页并筛选带搜索回退的请求；详情里能看到触发原因、原生错误与最终提供方。</p>
          </div>
          <button type="button" className="ghost-button" onClick={onOpenLogs}>
            查看搜索回退日志
          </button>
        </section>
      )}
    </div>
  );
}

function endpointSummary(fallback: WebSearchFallbackFormState): string {
  const names: string[] = [];
  if (fallback.mysearch.url.trim()) names.push("MySearch");
  if (fallback.tavily.url.trim()) names.push("Tavily");
  return names.length > 0 ? names.join(" → ") : "未配置";
}

function envStatus(
  name: string,
  enabled: boolean,
  presence: Record<string, boolean> | null
): { tone: "set" | "missing" | "invalid"; label: string } | null {
  const trimmed = name.trim();
  if (!enabled || !trimmed) return null;
  if (!ENV_NAME_PATTERN.test(trimmed)) return { tone: "invalid", label: "变量名无效" };
  if (!presence || !(trimmed in presence)) return null;
  return presence[trimmed] ? { tone: "set", label: "已设置" } : { tone: "missing", label: "未设置" };
}

function EnvStatusBadge({ status }: { status: { tone: "set" | "missing" | "invalid"; label: string } | null }) {
  if (!status) return null;
  return <span className={`search-fallback-env-badge is-${status.tone}`}>{status.label}</span>;
}
