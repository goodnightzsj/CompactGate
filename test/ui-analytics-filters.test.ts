import { describe, expect, it } from "vitest";
import { analyticsScopeHint, resolveAnalyticsScope } from "../src/ui/analytics/AnalyticsFilters.js";

describe("analytics scope filters", () => {
  it("resolves UI filter values into stats query parameters", () => {
    expect(resolveAnalyticsScope({ routeFilter: "all" })).toEqual({
      routeFilter: "all",
      sceneFilter: "all",
      statusFilter: "all",
      modelFilter: undefined,
      profileFilter: undefined,
      statsRoute: undefined,
      statsScene: undefined,
      statsStatus: undefined,
      statsModel: undefined,
      statsProfile: undefined
    });
    expect(resolveAnalyticsScope({
      routeFilter: "claude",
      sceneFilter: "background",
      statusFilter: "error",
      modelFilter: "alpha",
      profileFilter: "p1"
    })).toMatchObject({
      statsRoute: "claude",
      statsScene: "background",
      statsStatus: "error",
      statsModel: "alpha",
      statsProfile: "p1"
    });
    // Unknown model and unrecorded profile are explicit scopes, not "all".
    expect(resolveAnalyticsScope({ routeFilter: "all", modelFilter: null, profileFilter: null }))
      .toMatchObject({ statsModel: null, statsProfile: null });
  });

  it("builds the shared scope hint wording", () => {
    const hint = (
      value: Parameters<typeof resolveAnalyticsScope>[0],
      profileOptions?: Parameters<typeof analyticsScopeHint>[1]
    ) => analyticsScopeHint(resolveAnalyticsScope(value), profileOptions);
    expect(hint({ routeFilter: "all" })).toBeNull();
    expect(hint({ routeFilter: "claude" })).toBe("仅统计 Claude 通道 · 下钻日志自动带上通道筛选");
    expect(hint({ routeFilter: "all", sceneFilter: "background" }))
      .toBe("仅统计 Claude 场景：后台任务 · 下钻日志自动带上场景筛选");
    expect(hint({ routeFilter: "claude", sceneFilter: "background" }))
      .toBe("仅统计 Claude 通道 · Claude 场景：后台任务 · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "all", statusFilter: "error" }))
      .toBe("仅统计 状态：错误 · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "all", statusFilter: "normal" }))
      .toBe("仅统计 状态：正常 · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "all", modelFilter: "alpha" }))
      .toBe("仅统计 响应模型：alpha · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "all", modelFilter: null }))
      .toBe("仅统计 响应模型：未识别模型 · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "all", profileFilter: "p1" }, [{ value: "p1", label: "Codex A" }]))
      .toBe("仅统计 档案：Codex A · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "all", profileFilter: null }))
      .toBe("仅统计 档案：未记录档案 · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "all", profileFilter: "ghost" }))
      .toBe("仅统计 档案：ghost · 下钻日志自动带上筛选");
    expect(hint({ routeFilter: "claude", statusFilter: "error", modelFilter: "alpha" }))
      .toBe("仅统计 Claude 通道 · 状态：错误 · 响应模型：alpha · 下钻日志自动带上筛选");
  });
});
