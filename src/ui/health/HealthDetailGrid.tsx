import { useState } from "react";
import type { HealthResponse } from "../../shared/types.js";

export function HealthDetailGrid({
  health,
  failedRoutes,
  attentionRoutes
}: {
  health: HealthResponse | null;
  failedRoutes: number;
  attentionRoutes: number;
}) {
  const needsAttention = failedRoutes > 0 || attentionRoutes > 0;
  // The label used to be swapped with font-size: 0 plus a ::after, which leaves
  // both the old and the new wording in the accessibility tree: the summary
  // announced "展开查看" and "收起" at the same time.
  const [jsonOpen, setJsonOpen] = useState(false);

  return (
    <section id="health-detail" className={`health-detail-grid ${needsAttention ? "" : "is-compact"}`}>
      {needsAttention && <section className="health-notes" aria-labelledby="health-notes-title">
        <div className="health-card-head">
          <p className="eyebrow">检查清单</p>
          <h2 id="health-notes-title">如何判断现在能不能接请求</h2>
        </div>

        <div className="health-checklist">
          <div className={`health-check-row is-${health?.listen ? "good" : "warn"}`}>
            <span>01</span>
            <p>监听地址可见，说明代理进程已经启动并绑定到本地端口。</p>
          </div>
          <div className={`health-check-row is-${failedRoutes > 0 ? "bad" : "good"}`}>
            <span>02</span>
            <p>上游状态显示“已配置”，说明基础地址格式合法。</p>
          </div>
          <div className={`health-check-row is-${attentionRoutes > 0 ? "warn" : "good"}`}>
            <span>03</span>
            <p>如果显示“缺密钥”，代理仍能启动，但转发前需要先在控制台里直接保存访问密钥，或依赖旧配置里的环境变量回退。</p>
          </div>
        </div>
      </section>}

      <details
        className="health-json-panel"
        onToggle={(event) => setJsonOpen(event.currentTarget.open)}
      >
        <summary>
          <span>
            <small>响应内容</small>
            <strong>原始健康响应</strong>
          </span>
          <span className="health-json-action">{jsonOpen ? "收起" : "展开查看"}</span>
        </summary>

        <pre className="health-json">
          {health ? JSON.stringify(health, null, 2) : '{\n  "status": "loading"\n}'}
        </pre>
      </details>
    </section>
  );
}
