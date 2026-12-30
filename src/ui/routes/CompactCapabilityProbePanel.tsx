import { useId, useState } from "react";
import type { CompactCapabilityProbeResult } from "../../shared/types.js";
import { upstreamProtocolLabel } from "../config/profile-utils.js";
import { api, errorSummary } from "../shared/api.js";
import { formatMetricNumber } from "../shared/format.js";

type ProbeState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; result: CompactCapabilityProbeResult }
  | { status: "error"; error: string };

/**
 * Operator-triggered compaction probe: POST /api/compact/capability-probe runs
 * one bounded real compaction request through the active compact route (model
 * mapping, OAuth and client identity included) without writing request logs.
 * The explicit click owns the upstream cost, so there is no automatic run.
 */
export function CompactCapabilityProbePanel({ model = "" }: { model?: string }) {
  const headingId = useId();
  const [probeModel, setProbeModel] = useState(model);
  const [state, setState] = useState<ProbeState>({ status: "idle" });
  const running = state.status === "loading";

  async function runProbe() {
    if (running) return;
    setState({ status: "loading" });
    try {
      const trimmed = probeModel.trim();
      const result = await api<CompactCapabilityProbeResult>("/api/compact/capability-probe", {
        method: "POST",
        body: JSON.stringify(trimmed ? { model: trimmed } : {})
      });
      setState({ status: "done", result });
    } catch (cause) {
      setState({ status: "error", error: errorSummary(cause) });
    }
  }

  return <section className="compact-probe" aria-labelledby={headingId}>
    <div className="compact-probe-head">
      <div>
        <p className="eyebrow">压缩能力探测</p>
        <h3 id={headingId}>向压缩上游发送一次真实探测请求</h3>
        <p className="compact-probe-subtitle">使用当前已生效的压缩路由与模型映射，最多 30 秒 / 512 KiB；可能消耗少量上游 Token，不写入请求日志。</p>
      </div>
      <button type="button" className="btn btn-sm compact-probe-run" disabled={running} onClick={() => void runProbe()}>
        {running ? "探测中..." : "探测压缩能力"}
      </button>
    </div>
    <label className="compact-probe-field">
      <span>请求模型</span>
      <input
        className="input compact-probe-model"
        value={probeModel}
        placeholder="例如 gpt-5-codex；留空使用已配置模型覆盖"
        aria-label="探测请求模型"
        onChange={(event) => setProbeModel(event.target.value)}
      />
    </label>
    {state.status === "error" && <p className="error-banner compact-probe-error" role="alert">探测失败：{state.error}</p>}
    {state.status === "done" && <ProbeResult result={state.result} />}
  </section>;
}

function ProbeResult({ result }: { result: CompactCapabilityProbeResult }) {
  const usage = result.usage;
  const usageText = usage
    ? `输入 ${formatMetricNumber(usage.inputTokens)} · 输出 ${formatMetricNumber(usage.outputTokens)} · 总计 ${formatMetricNumber(usage.totalTokens)}`
    : "-";
  return <div className="compact-probe-result" role="status">
    <div className="compact-probe-result-head">
      <span className={`compact-probe-badge ${result.supported ? "is-good" : "is-bad"}`}>
        {result.supported ? "支持原生压缩" : "不支持原生压缩"}
      </span>
      {result.failure_reason && <span className="compact-probe-failure">{result.failure_reason}</span>}
    </div>
    <dl className="compact-probe-metrics">
      <div><dt>协议</dt><dd>{upstreamProtocolLabel(result.protocol)}</dd></div>
      <div><dt>上游状态</dt><dd>{result.upstream_status ?? "-"}</dd></div>
      <div><dt>终止事件</dt><dd>{result.terminal_event ?? "-"}</dd></div>
      <div><dt>压缩项数</dt><dd>{formatMetricNumber(result.compaction_item_count)}</dd></div>
      <div><dt>Token 用量</dt><dd>{usageText}</dd></div>
    </dl>
  </div>;
}
