// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  ClaudeScene,
  HealthClaudeKey,
  HealthClaudeScene,
  HealthClaudeScheduling,
  HealthResponse
} from "../src/shared/types.js";
import { HealthClaudeSchedulingSection } from "../src/ui/health/HealthClaudeSchedulingSection.js";

const SCENES: ClaudeScene[] = ["default", "long_context", "background", "web_search", "thinking", "image"];

function claudeKey(overrides: Partial<HealthClaudeKey> = {}): HealthClaudeKey {
  return {
    key_id: "k1",
    key_label: "",
    is_direct: false,
    priority: 0,
    state: "healthy",
    in_flight: 0,
    sticky_sessions: 0,
    successes: 0,
    failures: 0,
    auth_failures: 0,
    quota_failures: 0,
    rate_limit_failures: 0,
    transient_failures: 0,
    cooldown_until: null,
    quarantine_until: null,
    rate_limit_until: null,
    sticky_only_until: null,
    last_result_at: null,
    last_first_token_ms: null,
    ...overrides
  };
}

function claudeScene(scene: ClaudeScene, overrides: Partial<HealthClaudeScene> = {}): HealthClaudeScene {
  return {
    scene,
    profile_id: null,
    profile_name: null,
    model: null,
    effective_profile_id: null,
    effective_profile_name: null,
    ...overrides
  };
}

function schedulingHealth(overrides: Partial<HealthClaudeScheduling> = {}): HealthResponse {
  return {
    claude_scheduling: {
      active_profile_id: null,
      active_profile_name: null,
      long_context_bytes: 0,
      scenes: SCENES.map((scene) => claudeScene(scene)),
      profiles: [],
      ...overrides
    }
  } as unknown as HealthResponse;
}

describe("HealthClaudeSchedulingSection", () => {
  it("waits for the first health sample", () => {
    const markup = renderToStaticMarkup(<HealthClaudeSchedulingSection health={null} onRefresh={() => undefined} />);
    expect(markup).toContain("Claude 调度");
    expect(markup).toContain("等待健康采样");
  });

  it("renders the default route and an empty key pool", () => {
    const markup = renderToStaticMarkup(<HealthClaudeSchedulingSection
      health={schedulingHealth({
        profiles: [{
          profile_id: null,
          profile_name: null,
          active: true,
          key_strategy: "fill_first",
          rotation_opt_out: false,
          sticky_reserve_seconds: 0,
          keys: []
        }]
      })}
      onRefresh={() => undefined}
      onConfigure={() => undefined}
    />);
    expect(markup).toContain("默认路由");
    expect(markup).toContain("0 / 6");
    expect(markup).toContain("0 把");
    expect(markup).toContain("长上下文阈值：未启用");
    expect(markup).toContain("默认对话");
    expect(markup).toContain("长上下文");
    expect(markup).toContain("跟随请求模型");
    expect(markup).toContain("尚未配置 Claude 档案或启用的密钥池。");
    expect(markup).toContain("配置 Claude 路由");
  });

  it("shows queued requests and admission limits for a Claude key", () => {
    const markup = renderToStaticMarkup(<HealthClaudeSchedulingSection
      health={schedulingHealth({
        profiles: [{
          profile_id: null,
          profile_name: null,
          active: true,
          key_strategy: "fill_first",
          rotation_opt_out: false,
          sticky_reserve_seconds: 0,
          keys: [claudeKey({
            key_id: "k1",
            key_label: "主键",
            in_flight: 1,
            queued: 1,
            admission: { max_in_flight: 1, max_pending: 2, max_wait_ms: 5_000 }
          })]
        }]
      })}
      onRefresh={() => undefined}
      onConfigure={() => undefined}
    />);
    expect(markup).toContain("排队 1");
    expect(markup).toContain("准入 并发 1 / 等待 2 / 5000ms");
  });

  it("shows local rate limit policy and window occupancy for a Claude key", () => {
    const markup = renderToStaticMarkup(<HealthClaudeSchedulingSection
      health={schedulingHealth({
        profiles: [{
          profile_id: null,
          profile_name: null,
          active: true,
          key_strategy: "fill_first",
          rotation_opt_out: false,
          sticky_reserve_seconds: 0,
          keys: [claudeKey({
            key_id: "k1",
            key_label: "主键",
            rate_limit: { max_requests: 3, window_ms: 60_000 },
            rate_limit_usage: { used: 1, remaining: 2, reset_at: "2026-12-31T12:01:00.000Z" }
          })]
        }]
      })}
      onRefresh={() => undefined}
      onConfigure={() => undefined}
    />);
    expect(markup).toContain("速率 3 次 / 60000ms · 窗口 1/3");
    expect(markup).not.toContain("窗口 1/3 已满");
    expect(markup).not.toContain("速率窗口已满");
  });

  it("shows scene bindings, profile pools and per-key health", () => {
    const markup = renderToStaticMarkup(<HealthClaudeSchedulingSection health={schedulingHealth({
      active_profile_id: "claude-main",
      active_profile_name: "Claude Main",
      long_context_bytes: 4096,
      scenes: [
        claudeScene("default", { effective_profile_id: "claude-main", effective_profile_name: "Claude Main" }),
        claudeScene("long_context", { effective_profile_id: "claude-main", effective_profile_name: "Claude Main" }),
        claudeScene("background", {
          profile_id: "claude-cheap",
          profile_name: "Claude Cheap",
          model: "haiku-model",
          effective_profile_id: "claude-cheap",
          effective_profile_name: "Claude Cheap"
        }),
        claudeScene("web_search", { effective_profile_id: "claude-main", effective_profile_name: "Claude Main" }),
        claudeScene("thinking", {
          model: "think-model",
          effective_profile_id: "claude-main",
          effective_profile_name: "Claude Main"
        }),
        claudeScene("image", { effective_profile_id: "claude-main", effective_profile_name: "Claude Main" })
      ],
      profiles: [
        {
          profile_id: "claude-main",
          profile_name: "Claude Main",
          active: true,
          key_strategy: "fill_first",
          rotation_opt_out: false,
          sticky_reserve_seconds: 0,
          keys: [claudeKey({
            key_id: "direct",
            key_label: "",
            is_direct: true,
            priority: 10,
            state: "healthy",
            successes: 2,
            in_flight: 1,
            sticky_sessions: 3,
            last_first_token_ms: 321,
            last_result_at: "2026-12-29T00:00:00.000Z"
          })]
        },
        {
          profile_id: "claude-cheap",
          profile_name: "Claude Cheap",
          active: false,
          key_strategy: "spread",
          rotation_opt_out: true,
          sticky_reserve_seconds: 60,
          keys: [claudeKey({
            key_id: "k1",
            key_label: "备用密钥",
            is_direct: false,
            priority: 0,
            state: "quarantined",
            failures: 4,
            auth_failures: 1,
            quota_failures: 1,
            rate_limit_failures: 1,
            transient_failures: 1,
            quarantine_until: "2026-12-29T00:30:00.000Z",
            rate_limit_until: "2026-12-29T00:02:00.000Z",
            sticky_only_until: "2026-12-29T00:03:00.000Z"
          })]
        }
      ]
    })} onRefresh={() => undefined} />);

    expect(markup).toContain("Claude Main");
    expect(markup).toContain("2 / 6");
    expect(markup).toContain("2 把");
    expect(markup).toContain("长上下文阈值：4096 bytes");
    expect(markup).toContain("后台任务");
    expect(markup).toContain("Claude Cheap");
    expect(markup).toContain("模型 haiku-model");
    expect(markup).toContain("指定档案");
    expect(markup).toContain("思考");
    expect(markup).toContain("模型 think-model");
    expect(markup).toContain("仅改模型");
    expect(markup).toContain("当前档案");
    expect(markup).toContain("不轮换");
    expect(markup).toContain("分摊轮询");
    expect(markup).toContain("先用满一把");
    expect(markup).toContain("仅粘性保留 60s");
    expect(markup).toContain("直连密钥");
    expect(markup).toContain("备用密钥");
    expect(markup).toContain("优先级 10");
    expect(markup).toContain("正常");
    expect(markup).toContain("已隔离");
    expect(markup).toContain("成功 2 · 失败 0");
    expect(markup).toContain("成功 0 · 失败 4");
    expect(markup).toContain("进行中 1");
    expect(markup).toContain("粘性会话 3");
    expect(markup).toContain("首字 321 ms");
    expect(markup).toContain("隔离至");
    expect(markup).toContain("限流至");
    expect(markup).toContain("仅粘性会话至");
    expect(markup).toContain("失败构成");
    expect(markup).toContain("认证 1 · 配额 1 · 限流 1 · 临时 1");
  });

  it("opens Claude route configuration from the header action", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onConfigure = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthClaudeSchedulingSection
        health={schedulingHealth()}
        onRefresh={() => undefined}
        onConfigure={onConfigure}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "配置 Claude 路由")!.click());
      expect(onConfigure).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("shows reset actions only when a key has evidence or sticky sessions", () => {
    const clean = renderToStaticMarkup(<HealthClaudeSchedulingSection
      health={schedulingHealth({ profiles: [profile([claudeKey({ successes: 3 })])] })}
      onRefresh={() => undefined}
    />);
    expect(clean).not.toContain("重置健康");
    expect(clean).not.toContain("清除粘性会话");

    const unhealthy = renderToStaticMarkup(<HealthClaudeSchedulingSection
      health={schedulingHealth({
        profiles: [profile([claudeKey({ state: "quarantined", failures: 1, auth_failures: 1 })])]
      })}
      onRefresh={() => undefined}
    />);
    expect(unhealthy).toContain("重置健康");
    expect(unhealthy).not.toContain("清除粘性会话");

    const sticky = renderToStaticMarkup(<HealthClaudeSchedulingSection
      health={schedulingHealth({ profiles: [profile([claudeKey({ sticky_sessions: 2 })])] })}
      onRefresh={() => undefined}
    />);
    expect(sticky).not.toContain("重置健康");
    expect(sticky).toContain("清除粘性会话");
  });

  it("resets key health only after inline confirmation and refreshes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/claude-scheduling/reset" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          profile_id: "claude-main",
          key_id: "main-1",
          scope: "health",
          confirm: true
        });
        return Response.json({
          profile_id: "claude-main",
          key_id: "main-1",
          scope: "health",
          health_reset: true,
          stickiness_cleared: 0
        });
      }
      throw new Error(`Unexpected: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthClaudeSchedulingSection
        health={schedulingHealth({
          profiles: [profile([claudeKey({
            key_id: "main-1",
            key_label: "主密钥",
            state: "quarantined",
            failures: 1,
            auth_failures: 1
          })], { profile_id: "claude-main", profile_name: "Claude Main" })]
        })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "重置健康")!.click());
      expect(host.textContent).toContain("确认重置 主密钥 的健康状态");
      expect(fetchMock).not.toHaveBeenCalled();

      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认重置")!.click());
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("已重置 主密钥 的健康状态，下一次请求会重新探测。");
      expect(onRefresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("clears key sticky sessions after confirmation and reports the cleared count", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/claude-scheduling/reset" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          profile_id: null,
          key_id: "k1",
          scope: "stickiness",
          confirm: true
        });
        return Response.json({
          profile_id: null,
          key_id: "k1",
          scope: "stickiness",
          health_reset: false,
          stickiness_cleared: 2
        });
      }
      throw new Error(`Unexpected: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthClaudeSchedulingSection
        health={schedulingHealth({
          profiles: [profile([claudeKey({ key_id: "k1", sticky_sessions: 2 })], {
            profile_id: null,
            profile_name: null
          })]
        })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "清除粘性会话")!.click());
      expect(host.textContent).toContain("确认清除 未命名密钥 的 2 个粘性会话");

      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认清除")!.click());
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("已清除 未命名密钥 的 2 个粘性会话。");
      expect(onRefresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("cancels a pending key reset without calling the API", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthClaudeSchedulingSection
        health={schedulingHealth({ profiles: [profile([claudeKey({ sticky_sessions: 1 })])] })}
        onRefresh={() => undefined}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "清除粘性会话")!.click());
      expect(host.textContent).toContain("确认清除 未命名密钥 的 1 个粘性会话");
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "取消")!.click());
      expect(host.textContent).not.toContain("确认清除 未命名密钥");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("surfaces key reset errors without refreshing", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/claude-scheduling/reset" && init?.method === "POST") {
        return Response.json({ error: "Claude key not found." }, { status: 404 });
      }
      throw new Error(`Unexpected: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthClaudeSchedulingSection
        health={schedulingHealth({
          profiles: [profile([claudeKey({ state: "cooling", failures: 3 })])]
        })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "重置健康")!.click());
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认重置")!.click());
      expect(host.querySelector(".health-claude-scheduling-feedback[role='alert']")?.textContent)
        .toContain("Claude key not found.");
      expect(onRefresh).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

function profile(
  keys: HealthClaudeKey[],
  overrides: Partial<HealthClaudeScheduling["profiles"][number]> = {}
): HealthClaudeScheduling["profiles"][number] {
  return {
    profile_id: "claude-main",
    profile_name: "Claude Main",
    active: true,
    key_strategy: "fill_first",
    rotation_opt_out: false,
    sticky_reserve_seconds: 0,
    keys,
    ...overrides
  };
}
