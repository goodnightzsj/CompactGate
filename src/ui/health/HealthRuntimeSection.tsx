import type { HealthResponse } from "../../shared/types.js";
import { compactionModeLabel } from "../logs/log-utils.js";
import { formatByteSize, formatShortDateTime } from "../shared/format.js";

function protocolLabel(protocol: HealthResponse["codex"]["observed_protocol"]): string {
  if (protocol === "mixed") return "混合协议";
  if (protocol === "unknown") return "未观测";
  return compactionModeLabel(protocol);
}

function identitySourceLabel(source: "extracted" | "version_tracked" | null): string {
  if (source === "extracted") return "本机提取";
  if (source === "version_tracked") return "版本跟踪";
  return "未解析";
}

/**
 * Runtime-facing health that is not an upstream route: log persistence,
 * the detected Codex client/protocol, and client identity resolution. Uses the
 * same health snapshot the rest of the page already polls.
 */
export function HealthRuntimeSection({ health }: { health: HealthResponse | null }) {
  if (!health) {
    return (
      <section className="health-runtime" aria-labelledby="health-runtime-title">
        <div className="health-card-head">
          <h2 id="health-runtime-title">存储与客户端</h2>
        </div>
        <p className="health-runtime-empty" role="status">等待健康采样以显示日志库、Codex 客户端与客户端身份状态。</p>
      </section>
    );
  }

  const logger = health.logger;
  const capture = health.capture ?? { directory: null, bytes: null, max_bytes: 0 };
  const codex = health.codex;
  const identity = health.client_identity;
  const loggerOk = logger.persist_error_count === 0;
  const localVersion = codex.local_client
    ? `${codex.local_client.name} ${codex.local_client.raw_version}${codex.local_client.variant ? ` · ${codex.local_client.variant}` : ""}`
    : "未检测到";
  const protocolSource = codex.protocol_source === "request"
    ? "实际观测"
    : codex.protocol_source === "version_baseline" ? "版本基线" : "未观测";

  return (
    <section className="health-runtime" aria-labelledby="health-runtime-title">
      <div className="health-card-head">
        <h2 id="health-runtime-title">存储与客户端</h2>
      </div>
      <div className="health-runtime-grid">
        <article className="health-runtime-card">
          <div className="health-runtime-card-head">
            <h3>日志库持久化</h3>
            <span className={`health-runtime-badge ${loggerOk ? "is-good" : "is-bad"}`}>
              {loggerOk ? "正常" : `${logger.persist_error_count} 次写入失败`}
            </span>
          </div>
          <dl>
            <div>
              <dt>最近错误</dt>
              <dd>
                {logger.last_persist_error
                  ? `${logger.last_persist_error}${logger.last_persist_error_at ? ` · ${formatShortDateTime(logger.last_persist_error_at)}` : ""}`
                  : "无"}
              </dd>
            </div>
            <div><dt>数据库</dt><dd><code>{logger.database_path}</code></dd></div>
            <StorageMeter
              label="数据库占用"
              bytes={logger.database_bytes}
              maxBytes={logger.database_max_bytes}
            />
            {capture.directory ? (
              <>
                <div><dt>抓包目录</dt><dd><code>{capture.directory}</code></dd></div>
                <StorageMeter
                  label="抓包占用"
                  bytes={capture.bytes}
                  maxBytes={capture.max_bytes}
                  pending={capture.bytes === null}
                />
              </>
            ) : (
              <div><dt>抓包</dt><dd>未启用</dd></div>
            )}
          </dl>
        </article>

        <article className="health-runtime-card">
          <div className="health-runtime-card-head">
            <h3>Codex 客户端</h3>
            <span className="health-runtime-badge">{protocolSource}</span>
          </div>
          <dl>
            <div><dt>本机版本</dt><dd>{localVersion}</dd></div>
            <div>
              <dt>观测协议</dt>
              <dd>{protocolLabel(codex.observed_protocol)}{codex.observed_at ? ` · ${formatShortDateTime(codex.observed_at)}` : ""}</dd>
            </div>
            <div>
              <dt>置信度</dt>
              <dd>{codex.confidence === "observed" ? "来自真实请求" : codex.confidence === "inferred" ? "版本基线推断" : "未知"}</dd>
            </div>
          </dl>
        </article>

        <article className="health-runtime-card">
          <div className="health-runtime-card-head">
            <h3>客户端身份</h3>
            <span className={`health-runtime-badge ${identity.enabled ? "is-good" : ""}`}>
              {identity.enabled ? "已启用" : "已关闭"}
            </span>
          </div>
          <dl>
            {(["codex", "claude"] as const).map((kind) => {
              const resolved = identity.resolved[kind];
              return (
                <div key={kind}>
                  <dt>{kind === "codex" ? "Codex" : "Claude"}</dt>
                  <dd>
                    {resolved.user_agent ? <code>{resolved.user_agent}</code> : "未解析"}
                    {resolved.source ? ` · ${identitySourceLabel(resolved.source)}` : ""}
                    {resolved.fell_back ? " · 已回退" : ""}
                  </dd>
                </div>
              );
            })}
          </dl>
        </article>
      </div>
    </section>
  );
}

function StorageMeter({
  label,
  bytes,
  maxBytes,
  pending = false
}: {
  label: string;
  bytes: number | null;
  maxBytes: number | null;
  pending?: boolean;
}) {
  const percent = bytes !== null && maxBytes !== null && maxBytes > 0
    ? Math.min(100, Math.round((bytes / maxBytes) * 100))
    : null;
  const tone = percent === null ? "" : percent >= 100 ? "is-bad" : percent >= 80 ? "is-warn" : "is-good";
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <span className="health-storage-value">
          {pending ? "统计中…" : formatByteSize(bytes)}
          {maxBytes !== null && maxBytes > 0 ? ` / ${formatByteSize(maxBytes)}` : ""}
          {percent !== null ? ` · ${percent}%` : ""}
        </span>
        {percent !== null && (
          <span
            className={`health-storage-meter ${tone}`}
            role="progressbar"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <span style={{ width: `${percent}%` }} />
          </span>
        )}
      </dd>
    </div>
  );
}
