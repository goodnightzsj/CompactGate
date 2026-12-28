import { useState } from "react";
import type { HealthResponse, HealthSearchFallback, UpstreamProtocol } from "../../shared/types.js";
import { webSearchFallbackTriggerLabel } from "../../shared/web-search-fallback.js";
import { upstreamProtocolLabel } from "../config/profile-utils.js";
import { api, errorSummary } from "../shared/api.js";
import { formatShortDateTime } from "../shared/format.js";

const PROVIDERS: Record<"mysearch" | "tavily", { title: string; role: string }> = {
  mysearch: { title: "MySearch", role: "主用" },
  tavily: { title: "Tavily", role: "失败回退" }
};

const PROTOCOLS: readonly UpstreamProtocol[] = ["openai_responses", "anthropic_messages", "openai_chat"];

function protocolDisplay(protocol: string | null): string {
  if (!protocol) return "未知协议";
  return PROTOCOLS.includes(protocol as UpstreamProtocol)
    ? upstreamProtocolLabel(protocol as UpstreamProtocol)
    : protocol;
}

function routeDisplay(route: string | null): string {
  if (route === "codex") return "Codex";
  if (route === "claude") return "Claude";
  return route ?? "旧记录";
}

/**
 * Runtime view of the optional search fallback: endpoint readiness (env-var
 * presence only, never values) and the remembered unsupported-search scopes,
 * with an explicit confirmation before clearing that evidence.
 */
export function HealthSearchFallbackSection({
  health,
  onRefresh,
  onConfigure
}: {
  health: HealthResponse | null;
  onRefresh: () => void;
  onConfigure?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const fallback = health?.search_fallback ?? null;

  async function clearMemory() {
    setBusy(true);
    setFeedback(null);
    try {
      const result = await api<{ cleared: number }>("/api/search-fallback/memory/clear", {
        method: "POST",
        body: JSON.stringify({ confirm: true })
      });
      setConfirming(false);
      setFeedback({ kind: "success", text: `已清除 ${result.cleared} 条能力记忆，下次原生搜索会重新探测。` });
      onRefresh();
    } catch (error) {
      setFeedback({ kind: "error", text: errorSummary(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="health-search-fallback" aria-labelledby="health-search-fallback-title">
      <div className="health-card-head">
        <div>
          <p className="eyebrow">运行时</p>
          <h2 id="health-search-fallback-title">搜索回退</h2>
        </div>
        {onConfigure && (
          <button type="button" className="ghost-button" onClick={onConfigure}>编辑搜索回退配置</button>
        )}
      </div>
      {!fallback ? (
        <p className="health-runtime-empty" role="status">等待健康采样以显示搜索回退状态。</p>
      ) : (
        <>
          <div className="health-search-fallback-summary" aria-label="搜索回退摘要">
            <span>状态<strong className={fallback.configured ? "is-good" : ""}>{fallback.configured ? "已启用" : "未启用"}</strong></span>
            <span>触发策略<strong>{webSearchFallbackTriggerLabel(fallback.on_error)}</strong></span>
            <span>单次搜索上限<strong>每请求 {fallback.max_searches}</strong></span>
            <span>已记忆不支持<strong>{fallback.remembered_unsupported.count} 个连接</strong></span>
          </div>
          <div className="health-search-fallback-endpoints">
            {fallback.endpoints.map((endpoint) => (
              <EndpointCard key={endpoint.provider} endpoint={endpoint} />
            ))}
          </div>
          <MemoryBlock
            fallback={fallback}
            confirming={confirming}
            busy={busy}
            feedback={feedback}
            onConfirm={() => { setFeedback(null); setConfirming(true); }}
            onCancel={() => setConfirming(false)}
            onClear={() => void clearMemory()}
          />
        </>
      )}
    </section>
  );
}

function EndpointCard({ endpoint }: { endpoint: HealthSearchFallback["endpoints"][number] }) {
  const meta = PROVIDERS[endpoint.provider];
  const configured = endpoint.url.length > 0;
  return (
    <article className="health-search-fallback-card">
      <div className="health-runtime-card-head">
        <h3>{meta.title}<span className="health-search-fallback-role">{meta.role}</span></h3>
        <span className={`health-runtime-badge ${configured ? "is-good" : ""}`}>{configured ? "已配置" : "未配置"}</span>
      </div>
      <dl>
        <div><dt>MCP 端点</dt><dd>{configured ? <code>{endpoint.url}</code> : "未配置"}</dd></div>
        <div><dt>工具名</dt><dd><code>{endpoint.tool_name}</code></dd></div>
        <div>
          <dt>授权</dt>
          <dd>
            {endpoint.authorization_env ? (
              <>
                <code>{endpoint.authorization_env}</code>
                <span className={`health-search-fallback-env ${endpoint.authorization_configured ? "is-good" : "is-bad"}`}>
                  {endpoint.authorization_configured ? "环境变量已设置" : "环境变量未设置"}
                </span>
              </>
            ) : "无需鉴权"}
          </dd>
        </div>
      </dl>
    </article>
  );
}

function MemoryBlock({
  fallback,
  confirming,
  busy,
  feedback,
  onConfirm,
  onCancel,
  onClear
}: {
  fallback: HealthSearchFallback;
  confirming: boolean;
  busy: boolean;
  feedback: { kind: "success" | "error"; text: string } | null;
  onConfirm: () => void;
  onCancel: () => void;
  onClear: () => void;
}) {
  const memory = fallback.remembered_unsupported;
  return (
    <div className="health-search-fallback-memory">
      <div className="health-search-fallback-memory-head">
        <div>
          <h3>已记住不支持原生搜索的连接</h3>
          <p>按连接、模型与凭据隔离记忆；命中时直接改用 MCP，不再先探测原生搜索。清除后下次原生搜索会重新探测。</p>
        </div>
        {memory.count > 0 && !confirming && (
          <button type="button" className="ghost-button" onClick={onConfirm} disabled={busy}>
            清除能力记忆
          </button>
        )}
      </div>
      {confirming && (
        <div className="health-search-fallback-confirm" role="alert">
          <p>确认清除 {memory.count} 条能力记忆？不会删除日志或配置。</p>
          <div>
            <button type="button" className="solid-button danger-solid-button" onClick={onClear} disabled={busy}>
              {busy ? "正在清除…" : "确认清除"}
            </button>
            <button type="button" className="ghost-button" onClick={onCancel} disabled={busy}>取消</button>
          </div>
        </div>
      )}
      {feedback && (
        <p className={`health-search-fallback-feedback is-${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"} aria-live="polite">
          {feedback.text}
        </p>
      )}
      {memory.entries.length === 0 ? (
        <p className="health-search-fallback-empty">还没有记住的连接。</p>
      ) : (
        <ul className="health-search-fallback-entries">
          {memory.entries.map((entry, index) => (
            <li key={`${entry.observed_at}-${index}`}>
              <span className="health-search-fallback-entry-main">
                {routeDisplay(entry.route)} · {protocolDisplay(entry.protocol)} · {entry.model ?? "未知模型"}
              </span>
              <span className="health-search-fallback-entry-meta">
                {entry.tool_type ?? "web_search"} · {entry.host ?? "未知上游"} · {formatShortDateTime(entry.observed_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {memory.count > memory.entries.length && (
        <p className="health-search-fallback-more">仅显示最近 {memory.entries.length} 条，共 {memory.count} 条。</p>
      )}
    </div>
  );
}
