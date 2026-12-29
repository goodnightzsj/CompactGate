import type { Dispatch, SetStateAction } from "react";
import type { ConfigFormState } from "./types.js";

/**
 * Listen address is saved to config but only applies on the next process
 * start; editing it never restarts or rebinds the running service.
 */
export function ListenAddressPanel({
  form,
  onFormChange,
  savedListen,
  currentListen
}: {
  form: ConfigFormState;
  onFormChange: Dispatch<SetStateAction<ConfigFormState>>;
  savedListen: string | null;
  currentListen: string | null;
}) {
  const draftListen = form.listen.trim();
  const pendingRestart = Boolean(savedListen && currentListen && savedListen !== currentListen);
  return (
    <details className="config-advanced-settings listen-settings">
      <summary>服务监听地址 · 下次启动生效</summary>
      <div className="listen-settings-body">
        <p className="listen-settings-status">
          <span>已保存：<code>{savedListen ?? "等待配置"}</code></span>
          <span>当前进程：<code>{currentListen ?? "等待健康采样"}</code></span>
        </p>
        {pendingRestart && (
          <p className="listen-settings-note">已保存地址与当前进程不同，重启 CompactGate 后切换监听。</p>
        )}
        <label className="field" htmlFor="config-listen">
          <span className="field-label">监听地址（host:port）</span>
          <input
            id="config-listen"
            type="text"
            value={form.listen}
            placeholder="127.0.0.1:7865"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) =>
              onFormChange((previous) => ({ ...previous, listen: event.target.value }))
            }
          />
          <small>
            格式 host:port；IPv4 / 主机名如 127.0.0.1:7865，IPv6 使用 [::1]:7865。
            {draftListen !== (savedListen ?? "") && " 保存后不会重启当前服务，重启 CompactGate 后生效。"}
            {" "}Studio 管理页与代理入口共用此监听地址。
          </small>
        </label>
      </div>
    </details>
  );
}
