import { describe, expect, it } from "vitest";
import { logAdvancedFilterLabels } from "../src/ui/logs/log-filter-summary.js";

describe("log advanced filter labels", () => {
  it("returns no labels without filters", () => {
    expect(logAdvancedFilterLabels({})).toEqual([]);
  });

  it("labels every advanced filter in toolbar order", () => {
    expect(logAdvancedFilterLabels({
      responseModelFilter: "gpt-b",
      keyNameFilter: "primary-key",
      profileIdFilter: "p1",
      profileOptions: [{ value: "p1", label: "Codex A" }],
      outcomeFilter: "upstream_http_error",
      resultCategoryFilter: "rate_limit",
      endpointFilter: "/responses",
      statusCodeFilter: 429,
      errorSummaryFilter: "boom",
      minDurationMs: 1000,
      maxDurationMs: 5000,
      minFirstTokenMs: 100,
      maxFirstTokenMs: 500,
      minPostFirstTokenMs: 200,
      maxPostFirstTokenMs: 900,
      minGenerationTps: 10,
      maxGenerationTps: 50,
      searchRecoveryFilter: "native_error",
      sceneFilter: "background"
    })).toEqual([
      "响应模型：gpt-b",
      "凭据：primary-key",
      "档案：Codex A",
      "结果：上游 HTTP 错误",
      "结果类别：限流",
      "端点：/responses",
      "状态码：429",
      "错误：boom",
      "耗时 ≥ 1.00s",
      "耗时 < 5.00s",
      "首响应 ≥ 100ms",
      "首响应 < 500ms",
      "首响应后耗时 ≥ 200ms",
      "首响应后耗时 < 900ms",
      "生成速度 ≥ 10 tok/s",
      "生成速度 < 50 tok/s",
      "搜索回退：原生失败",
      "Claude 场景：后台任务"
    ]);
  });

  it("labels unknown-model, unlabeled-credential and unrecorded-profile groups", () => {
    expect(logAdvancedFilterLabels({
      responseModelFilter: null,
      keyNameFilter: null,
      profileIdFilter: null
    })).toEqual(["响应模型：未识别模型", "凭据：未标注凭据", "档案：未记录档案"]);
    // A profile missing from the options still shows its id instead of disappearing.
    expect(logAdvancedFilterLabels({
      profileIdFilter: "ghost",
      profileOptions: [{ value: "p1", label: "Codex A" }]
    })).toEqual(["档案：ghost"]);
  });
});
