// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SearchFallbackPanel } from "../src/ui/config/SearchFallbackPanel.js";
import { emptyForm, formToPatch } from "../src/ui/config/config-form-state.js";
import type { ConfigFormState } from "../src/ui/config/types.js";

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  setter.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("SearchFallbackPanel", () => {
  it("shows the disabled draft and locks the policy and endpoint fields", () => {
    const markup = renderToStaticMarkup(<SearchFallbackPanel form={emptyForm()} onFormChange={() => undefined} />);
    expect(markup).toContain("搜索回退未启用");
    expect(markup).toContain("状态<strong>未启用</strong>");
    expect(markup).toContain("策略<strong>—</strong>");
    expect(markup).toContain("端点<strong>—</strong>");
    expect(markup).toContain("搜索上限<strong>—</strong>");
    expect(markup.match(/<input id="web-search-fallback-mysearch-url"[^>]*>/)?.[0]).toContain("disabled");
    expect(markup.match(/<select id="web-search-fallback-on-error"[^>]*>/)?.[0]).toContain("disabled");
    expect(markup).not.toContain("至少填写一个 MCP 端点 URL");
    expect(markup).not.toContain("查看搜索回退日志");
  });

  it("summarizes an enabled draft and warns until an endpoint is filled", () => {
    const base = emptyForm();
    const enabled = { ...base, webSearchFallback: { ...base.webSearchFallback, enabled: true } };
    const emptyMarkup = renderToStaticMarkup(<SearchFallbackPanel form={enabled} onFormChange={() => undefined} />);
    expect(emptyMarkup).toContain("已启用，但还没有填写端点");
    expect(emptyMarkup).toContain("至少填写一个 MCP 端点 URL 后才能保存启用。");
    expect(emptyMarkup.match(/<input id="web-search-fallback-mysearch-url"[^>]*>/)?.[0]).not.toContain("disabled");

    const configured = {
      ...base,
      webSearchFallback: {
        enabled: true,
        onError: "always" as const,
        maxSearches: 6,
        mysearch: { url: "http://127.0.0.1:8765/mcp", authorizationEnv: "MYSEARCH_TOKEN", toolName: "search" },
        tavily: { url: "", authorizationEnv: "", toolName: "tavily_search" }
      }
    };
    const markup = renderToStaticMarkup(
      <SearchFallbackPanel form={configured} onFormChange={() => undefined} onOpenLogs={() => undefined} />
    );
    expect(markup).toContain("原生搜索失败时由 MCP 接管");
    expect(markup).toContain("始终 MCP");
    expect(markup).toContain("每请求 6");
    expect(markup).toContain('value="http://127.0.0.1:8765/mcp"');
    expect(markup).toContain("查看搜索回退日志");
  });

  it("edits the draft through the panel controls and opens the filtered logs", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ presence: {} })));
    let latest!: ConfigFormState;
    const onOpenLogs = vi.fn();
    function Harness() {
      const [form, setForm] = useState<ConfigFormState>(emptyForm);
      latest = form;
      return <SearchFallbackPanel form={form} onFormChange={setForm} onOpenLogs={onOpenLogs} />;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => host.querySelector<HTMLInputElement>("#web-search-fallback-enabled")!.click());
      expect(latest.webSearchFallback.enabled).toBe(true);

      const url = host.querySelector<HTMLInputElement>("#web-search-fallback-mysearch-url")!;
      expect(url.disabled).toBe(false);
      await act(async () => setInputValue(url, "http://127.0.0.1:8765/mcp"));
      expect(latest.webSearchFallback.mysearch.url).toBe("http://127.0.0.1:8765/mcp");
      expect(host.querySelector(".search-fallback-summary")?.textContent).toContain("MySearch");
      expect(host.querySelector(".search-fallback-warning")).toBeNull();

      await act(async () => setInputValue(host.querySelector<HTMLInputElement>("#web-search-fallback-mysearch-env")!, "MYSEARCH_TOKEN"));
      await act(async () => setSelectValue(host.querySelector<HTMLSelectElement>("#web-search-fallback-on-error")!, "search_failure"));
      await act(async () => setInputValue(host.querySelector<HTMLInputElement>("#web-search-fallback-max-searches")!, "8"));
      expect(latest.webSearchFallback).toMatchObject({ onError: "search_failure", maxSearches: 8 });
      expect(formToPatch(latest).web_search_fallback).toMatchObject({
        mysearch: { url: "http://127.0.0.1:8765/mcp", authorization_env: "MYSEARCH_TOKEN", tool_name: "search" },
        on_error: "search_failure",
        max_searches: 8
      });

      await act(async () => host.querySelector<HTMLButtonElement>(".search-fallback-links .ghost-button")!.click());
      expect(onOpenLogs).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("shows env readiness badges for valid draft names and flags invalid ones", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith("/api/config/env-presence")) {
        return Response.json({ presence: { SYNTHETIC_SET_TOKEN: true, SYNTHETIC_UNSET_TOKEN: false } });
      }
      throw new Error(`Unexpected: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    function Harness() {
      const [form, setForm] = useState<ConfigFormState>(emptyForm);
      return <SearchFallbackPanel form={form} onFormChange={setForm} />;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => host.querySelector<HTMLInputElement>("#web-search-fallback-enabled")!.click());
      const env = host.querySelector<HTMLInputElement>("#web-search-fallback-mysearch-env")!;
      await act(async () => setInputValue(env, "SYNTHETIC_SET_TOKEN"));
      await flush();
      expect(host.querySelector(".search-fallback-env-badge")?.textContent).toBe("已设置");
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/config/env-presence?names=SYNTHETIC_SET_TOKEN",
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );

      await act(async () => setInputValue(env, "SYNTHETIC_UNSET_TOKEN"));
      await flush();
      expect(host.querySelector(".search-fallback-env-badge")?.textContent).toBe("未设置");

      const callsBefore = fetchMock.mock.calls.length;
      await act(async () => setInputValue(env, "BAD-NAME"));
      await flush();
      expect(host.querySelector(".search-fallback-env-badge")?.textContent).toBe("变量名无效");
      expect(fetchMock.mock.calls.length).toBe(callsBefore);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
