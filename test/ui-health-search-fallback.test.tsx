// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HealthResponse, HealthSearchFallback } from "../src/shared/types.js";
import { HealthSearchFallbackSection } from "../src/ui/health/HealthSearchFallbackSection.js";

function fallbackHealth(overrides: Partial<HealthSearchFallback> = {}): HealthResponse {
  return {
    search_fallback: {
      configured: false,
      on_error: "unsupported",
      max_searches: 4,
      endpoints: [
        { provider: "mysearch", url: "", tool_name: "search", authorization_env: "", authorization_configured: null },
        { provider: "tavily", url: "", tool_name: "tavily_search", authorization_env: "", authorization_configured: null }
      ],
      remembered_unsupported: { count: 0, latest_observed_at: null, entries: [] },
      ...overrides
    }
  } as unknown as HealthResponse;
}

describe("HealthSearchFallbackSection", () => {
  it("waits for the first health sample", () => {
    const markup = renderToStaticMarkup(<HealthSearchFallbackSection health={null} onRefresh={() => undefined} />);
    expect(markup).toContain("搜索回退");
    expect(markup).toContain("等待健康采样");
  });

  it("renders the disabled default with unconfigured endpoints and no memory", () => {
    const markup = renderToStaticMarkup(
      <HealthSearchFallbackSection health={fallbackHealth()} onRefresh={() => undefined} onConfigure={() => undefined} />
    );
    expect(markup).toContain("未启用");
    expect(markup).toContain("仅原生不支持");
    expect(markup).toContain("每请求 4");
    expect(markup).toContain("0 个连接");
    expect(markup).toContain("MySearch");
    expect(markup).toContain("Tavily");
    expect(markup).toContain("未配置");
    expect(markup).toContain("无需鉴权");
    expect(markup).toContain("还没有记住的连接。");
    expect(markup).toContain("编辑搜索回退配置");
    expect(markup).not.toContain("清除能力记忆");
  });

  it("shows endpoint readiness, env-var presence and remembered scopes", () => {
    const markup = renderToStaticMarkup(<HealthSearchFallbackSection health={fallbackHealth({
      configured: true,
      on_error: "search_failure",
      max_searches: 6,
      endpoints: [
        { provider: "mysearch", url: "http://127.0.0.1:8765/mcp", tool_name: "search",
          authorization_env: "MYSEARCH_TOKEN", authorization_configured: true },
        { provider: "tavily", url: "https://mcp.tavily.com/mcp/", tool_name: "tavily_search",
          authorization_env: "TAVILY_API_KEY", authorization_configured: false }
      ],
      remembered_unsupported: {
        count: 3,
        latest_observed_at: "2026-12-28T12:34:00.000Z",
        entries: [{
          route: "claude", protocol: "anthropic_messages", tool_type: "web_search",
          model: "claude-x", host: "api.example", observed_at: "2026-12-28T12:34:00.000Z"
        }]
      }
    })} onRefresh={() => undefined} />);
    expect(markup).toContain("已启用");
    expect(markup).toContain("原生失败也回退");
    expect(markup).toContain("每请求 6");
    expect(markup).toContain("3 个连接");
    expect(markup).toContain("http://127.0.0.1:8765/mcp");
    expect(markup).toContain("环境变量已设置");
    expect(markup).toContain("环境变量未设置");
    expect(markup).toContain("Claude · Anthropic Messages · claude-x");
    expect(markup).toContain("web_search · api.example");
    expect(markup).toContain("仅显示最近 1 条，共 3 条。");
    expect(markup).toContain("清除能力记忆");
    expect(markup).not.toContain("编辑搜索回退配置");
  });

  it("opens the search fallback config tab from the header action", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onConfigure = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthSearchFallbackSection
        health={fallbackHealth()}
        onRefresh={() => undefined}
        onConfigure={onConfigure}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "编辑搜索回退配置")!.click());
      expect(onConfigure).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("clears remembered scopes only after inline confirmation and refreshes health", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/search-fallback/memory/clear" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ confirm: true });
        return Response.json({ cleared: 2 });
      }
      throw new Error(`Unexpected: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthSearchFallbackSection
        health={fallbackHealth({
          remembered_unsupported: {
            count: 2,
            latest_observed_at: "2026-12-28T12:34:00.000Z",
            entries: [
              { route: "codex", protocol: "openai_responses", tool_type: "web_search", model: "gpt-x",
                host: "upstream.example", observed_at: "2026-12-28T12:34:00.000Z" },
              { route: null, protocol: null, tool_type: null, model: null, host: null,
                observed_at: "2026-12-27T10:00:00.000Z" }
            ]
          }
        })}
        onRefresh={onRefresh}
      />));
      expect(host.textContent).toContain("旧记录");
      expect(host.textContent).toContain("未知协议");

      const trigger = [...host.querySelectorAll("button")].find((button) => button.textContent === "清除能力记忆")!;
      await act(async () => trigger.click());
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("确认清除 2 条能力记忆？不会删除日志或配置。");
      expect(fetchMock).not.toHaveBeenCalled();

      const confirm = [...host.querySelectorAll("button")].find((button) => button.textContent === "确认清除")!;
      await act(async () => confirm.click());
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("已清除 2 条能力记忆，下次原生搜索会重新探测。");
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
