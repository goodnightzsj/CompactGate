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
    const markup = renderToStaticMarkup(<HealthClaudeSchedulingSection health={null} />);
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
    })} />);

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
});
