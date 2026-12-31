// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  HealthResponse,
  PrimaryFailoverCandidateHealth,
  PrimaryFailoverHealth
} from "../src/shared/types.js";
import { HealthPrimaryFailoverSection } from "../src/ui/health/HealthPrimaryFailoverSection.js";

function candidate(overrides: Partial<PrimaryFailoverCandidateHealth> = {}): PrimaryFailoverCandidateHealth {
  return {
    candidate_id: "codex-a",
    profile_id: "codex-a",
    profile_name: "Codex A",
    name: "Codex A",
    key_id: null,
    key_label: null,
    active: true,
    rotation_opt_out: false,
    key_priority: 0,
    order: 0,
    state: "healthy",
    in_flight: 0,
    sticky_sessions: 0,
    successes: 3,
    failures: 0,
    auth_failures: 0,
    quota_failures: 0,
    transient_failures: 0,
    rate_limit_failures: 0,
    empty_stream_failures: 0,
    cooldown_until: null,
    quarantine_until: null,
    rate_limit_until: null,
    sticky_only_until: null,
    last_result_at: null,
    last_first_token_ms: null,
    model_cooldowns: [],
    ...overrides
  };
}

function failoverHealth(overrides: Partial<PrimaryFailoverHealth> = {}): HealthResponse {
  return {
    primary_failover: {
      mode: "auto",
      auto_schedule: true,
      forced_profile_id: null,
      forced_profile_name: null,
      candidates: [],
      ...overrides
    }
  } as unknown as HealthResponse;
}

describe("HealthPrimaryFailoverSection", () => {
  it("waits for the first health sample", () => {
    const markup = renderToStaticMarkup(<HealthPrimaryFailoverSection health={null} onRefresh={() => undefined} />);
    expect(markup).toContain("Primary 调度");
    expect(markup).toContain("等待健康采样");
  });

  it("renders an empty candidate list with the auto scheduling default", () => {
    const markup = renderToStaticMarkup(
      <HealthPrimaryFailoverSection health={failoverHealth()} onRefresh={() => undefined} onConfigure={() => undefined} />
    );
    expect(markup).toContain("自动调度");
    expect(markup).toContain("候选");
    expect(markup).toContain("0 个");
    expect(markup).toContain("当前没有可调度的 Codex Primary 候选");
    expect(markup).toContain("配置档案与路由");
    expect(markup).not.toContain("下一次 Primary 请求将强制选择");
  });

  it("shows queued requests and admission limits for a keyed candidate", () => {
    const markup = renderToStaticMarkup(<HealthPrimaryFailoverSection health={failoverHealth({
      candidates: [
        candidate({
          candidate_id: "pool#k1",
          profile_id: "pool",
          profile_name: "Pool",
          name: "Pool · 主键",
          key_id: "k1",
          key_label: "主键",
          in_flight: 1,
          queued: 2,
          admission: { max_in_flight: 1, max_pending: 4, max_wait_ms: 30_000 }
        })
      ]
    })} onRefresh={() => undefined} onConfigure={() => undefined} />);
    expect(markup).toContain("排队 2");
    expect(markup).toContain("准入 并发 1 / 等待 4 / 30000ms");
  });

  it("shows local rate limit policy and window occupancy", () => {
    const markup = renderToStaticMarkup(<HealthPrimaryFailoverSection health={failoverHealth({
      candidates: [
        candidate({
          candidate_id: "pool#k1",
          profile_id: "pool",
          profile_name: "Pool",
          name: "Pool · 主键",
          key_id: "k1",
          key_label: "主键",
          rate_limit: { max_requests: 2, window_ms: 60_000 },
          rate_limit_usage: { used: 2, remaining: 0, reset_at: "2026-12-31T12:01:00.000Z" }
        })
      ]
    })} onRefresh={() => undefined} onConfigure={() => undefined} />);
    expect(markup).toContain("速率 2 次 / 60000ms · 窗口 2/2 已满");
    expect(markup).toContain("速率窗口已满");
    expect(markup).toContain("1 个");
    expect(markup).toMatch(/可接新流量<strong class="">0 个<\/strong>/);
  });

  it("shows candidate health, load, deadlines, model cooldowns and failure breakdown", () => {
    const markup = renderToStaticMarkup(<HealthPrimaryFailoverSection health={failoverHealth({
      candidates: [
        candidate({
          candidate_id: "pool#k1",
          profile_id: "pool",
          profile_name: "Pool",
          name: "Pool · 主键",
          key_id: "k1",
          key_label: "主键",
          key_priority: 2,
          in_flight: 2,
          sticky_sessions: 4,
          successes: 5,
          failures: 3,
          rate_limit_failures: 1,
          transient_failures: 2,
          empty_stream_failures: 1,
          state: "rate_limited",
          rate_limit_until: "2026-12-28T12:00:00.000Z",
          sticky_only_until: "2026-12-28T12:01:00.000Z",
          last_result_at: "2026-12-28T11:55:00.000Z",
          last_first_token_ms: 321
        }),
        candidate({
          candidate_id: "codex-b",
          profile_id: "codex-b",
          profile_name: "Codex B",
          name: "Codex B",
          active: false,
          rotation_opt_out: true,
          state: "quarantined",
          failures: 1,
          auth_failures: 1,
          quarantine_until: "2026-12-28T12:30:00.000Z",
          model_cooldowns: [{
            model: "gpt-x",
            until: "2026-12-29T00:00:00.000Z",
            reason: "Upstream returned HTTP 404: model gpt-x not found."
          }]
        })
      ]
    })} onRefresh={() => undefined} />);
    expect(markup).toContain("2 个");
    expect(markup).toContain("可接新流量");
    expect(markup).toContain("冷却或隔离");
    expect(markup).toContain("Pool · 主键");
    expect(markup).toContain("当前档案");
    expect(markup).toContain("限流冷却");
    expect(markup).toContain("进行中 2");
    expect(markup).toContain("粘性会话 4");
    expect(markup).toContain("优先级 2");
    expect(markup).toContain("首字 321 ms");
    expect(markup).toContain("成功 5 · 失败 3");
    expect(markup).toContain("限流至");
    expect(markup).toContain("仅粘性会话至");
    expect(markup).toContain("失败构成");
    expect(markup).toContain("限流 1 · 临时 2 · 含空流 1");
    expect(markup).toContain("不轮换");
    expect(markup).toContain("已隔离");
    expect(markup).toContain("隔离至");
    expect(markup).toContain("模型冷却");
    expect(markup).toContain("gpt-x");
    expect(markup).toContain("model gpt-x not found");
    expect(markup).toContain("重置健康");
    expect(markup).toContain("清除粘性会话");
  });

  it("announces a pending forced profile in pinned mode", () => {
    const markup = renderToStaticMarkup(<HealthPrimaryFailoverSection health={failoverHealth({
      mode: "pinned",
      forced_profile_id: "codex-b",
      forced_profile_name: "Codex B",
      candidates: [candidate({ candidate_id: "codex-b", profile_id: "codex-b", profile_name: "Codex B", name: "Codex B" })]
    })} onRefresh={() => undefined} />);
    expect(markup).toContain("下一次请求强制指定");
    expect(markup).toContain("下一次 Primary 请求将强制选择");
    expect(markup).toContain("<strong>Codex B</strong>");
  });

  it("opens profile and route configuration from the header action", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onConfigure = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth()}
        onRefresh={() => undefined}
        onConfigure={onConfigure}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "配置档案与路由")!.click());
      expect(onConfigure).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("shows reset actions only when a candidate has evidence or sticky sessions", () => {
    const clean = renderToStaticMarkup(<HealthPrimaryFailoverSection
      health={failoverHealth({ candidates: [candidate()] })}
      onRefresh={() => undefined}
    />);
    expect(clean).not.toContain("重置健康");
    expect(clean).not.toContain("清除粘性会话");

    const unhealthy = renderToStaticMarkup(<HealthPrimaryFailoverSection
      health={failoverHealth({ candidates: [candidate({ state: "quarantined", failures: 1, auth_failures: 1 })] })}
      onRefresh={() => undefined}
    />);
    expect(unhealthy).toContain("重置健康");
    expect(unhealthy).not.toContain("清除粘性会话");

    const sticky = renderToStaticMarkup(<HealthPrimaryFailoverSection
      health={failoverHealth({ candidates: [candidate({ sticky_sessions: 2 })] })}
      onRefresh={() => undefined}
    />);
    expect(sticky).not.toContain("重置健康");
    expect(sticky).toContain("清除粘性会话");
  });

  it("resets candidate health only after inline confirmation and refreshes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/primary-failover/reset" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          candidate_id: "codex-a",
          scope: "health",
          confirm: true
        });
        return Response.json({
          candidate_id: "codex-a",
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
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth({ candidates: [candidate({ state: "quarantined", failures: 1, auth_failures: 1 })] })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "重置健康")!.click());
      expect(host.textContent).toContain("确认重置 Codex A 的健康状态");
      expect(fetchMock).not.toHaveBeenCalled();

      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认重置")!.click());
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("已重置 Codex A 的健康状态，下一次请求会重新探测。");
      expect(onRefresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("clears sticky sessions after confirmation and reports the cleared count", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/primary-failover/reset" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          candidate_id: "codex-a",
          scope: "stickiness",
          confirm: true
        });
        return Response.json({
          candidate_id: "codex-a",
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
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth({ candidates: [candidate({ sticky_sessions: 2 })] })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "清除粘性会话")!.click());
      expect(host.textContent).toContain("确认清除 Codex A 的 2 个粘性会话");

      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认清除")!.click());
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("已清除 Codex A 的 2 个粘性会话。");
      expect(onRefresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("cancels a pending reset without calling the API", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth({ candidates: [candidate({ sticky_sessions: 1 })] })}
        onRefresh={() => undefined}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "清除粘性会话")!.click());
      expect(host.textContent).toContain("确认清除 Codex A 的 1 个粘性会话");
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "取消")!.click());
      expect(host.textContent).not.toContain("确认清除 Codex A");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("offers forcing the next request only on the first candidate of each unforced profile", () => {
    const markup = renderToStaticMarkup(<HealthPrimaryFailoverSection
      health={failoverHealth({
        candidates: [
          candidate({ candidate_id: "pool#k1", profile_id: "pool", profile_name: "Pool", name: "Pool · 主键", key_id: "k1" }),
          candidate({ candidate_id: "pool#k2", profile_id: "pool", profile_name: "Pool", name: "Pool · 备用", key_id: "k2", active: false }),
          candidate({ candidate_id: "codex-b", profile_id: "codex-b", profile_name: "Codex B", name: "Codex B", active: false })
        ]
      })}
      onRefresh={() => undefined}
    />);
    expect(markup.match(/下次强制使用/g)).toHaveLength(2);
    expect(markup).not.toContain("取消强制选择");

    const pinned = renderToStaticMarkup(<HealthPrimaryFailoverSection
      health={failoverHealth({
        mode: "pinned",
        forced_profile_id: "pool",
        forced_profile_name: "Pool",
        candidates: [
          candidate({ candidate_id: "pool#k1", profile_id: "pool", profile_name: "Pool", name: "Pool · 主键", key_id: "k1" }),
          candidate({ candidate_id: "codex-b", profile_id: "codex-b", profile_name: "Codex B", name: "Codex B", active: false })
        ]
      })}
      onRefresh={() => undefined}
    />);
    expect(pinned.match(/下次强制使用/g)).toHaveLength(1);
    expect(pinned).toContain("取消强制选择");
  });

  it("forces the next request onto a profile only after inline confirmation and refreshes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/primary-failover/force" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          profile_id: "codex-b",
          confirm: true
        });
        return Response.json({
          forced_profile_id: "codex-b",
          forced_profile_name: "Codex B"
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
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth({ candidates: [candidate({
          candidate_id: "codex-b",
          profile_id: "codex-b",
          profile_name: "Codex B",
          name: "Codex B",
          active: false
        })] })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "下次强制使用")!.click());
      expect(host.textContent).toContain("确认强制下一次 Primary 请求使用 Codex B？");
      expect(host.textContent).toContain("将清除现有会话粘性");
      expect(fetchMock).not.toHaveBeenCalled();

      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认强制")!.click());
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("下一次 Primary 请求将强制选择 Codex B，之后恢复当前调度模式。");
      expect(onRefresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("cancels a pending forced selection and refreshes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/primary-failover/force" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          profile_id: null,
          confirm: true
        });
        return Response.json({
          forced_profile_id: null,
          forced_profile_name: null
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
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth({
          mode: "pinned",
          forced_profile_id: "codex-a",
          forced_profile_name: "Codex A",
          candidates: [candidate()]
        })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "取消强制选择")!.click());
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("已取消待生效的强制选择。");
      expect(onRefresh).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("surfaces force errors without refreshing and cancels force confirmation locally", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/primary-failover/force" && init?.method === "POST") {
        return Response.json({ error: "Primary profile not found." }, { status: 404 });
      }
      throw new Error(`Unexpected: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth({ candidates: [candidate()] })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "下次强制使用")!.click());
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "取消")!.click());
      expect(host.textContent).not.toContain("确认强制下一次 Primary 请求");
      expect(fetchMock).not.toHaveBeenCalled();

      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "下次强制使用")!.click());
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认强制")!.click());
      expect(host.textContent).toContain("Primary profile not found.");
      expect(host.querySelector(".health-primary-failover-feedback[role='alert']")?.textContent)
        .toContain("Primary profile not found.");
      expect(onRefresh).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("surfaces reset errors without refreshing", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/primary-failover/reset" && init?.method === "POST") {
        return Response.json({ error: "Primary candidate not found." }, { status: 404 });
      }
      throw new Error(`Unexpected: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<HealthPrimaryFailoverSection
        health={failoverHealth({ candidates: [candidate({ state: "cooling", failures: 11 })] })}
        onRefresh={onRefresh}
      />));
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "重置健康")!.click());
      await act(async () => [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "确认重置")!.click());
      expect(host.textContent).toContain("Primary candidate not found.");
      expect(host.querySelector(".health-primary-failover-feedback[role='alert']")?.textContent)
        .toContain("Primary candidate not found.");
      expect(onRefresh).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
