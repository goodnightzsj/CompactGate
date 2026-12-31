import { describe, expect, it } from "vitest";
import { selectionReasonLabel } from "../src/shared/route-meta.js";
import type { PrimarySelectionReason } from "../src/shared/types.js";

describe("selectionReasonLabel", () => {
  it("labels every primary selection reason and falls back to 默认", () => {
    const expected: Record<PrimarySelectionReason, string> = {
      explicit_profile: "显式档案",
      forced_profile: "手动切换强制",
      fixed_active: "固定当前档案",
      sticky: "会话粘性",
      priority: "优先级与健康评分",
      recovering: "候选均在冷却，选择最早恢复",
      model_not_available: "模型访问策略拒绝",
      empty: "无可用候选"
    };
    for (const [reason, label] of Object.entries(expected)) {
      expect(selectionReasonLabel(reason as PrimarySelectionReason)).toBe(label);
    }
    expect(selectionReasonLabel(undefined)).toBe("默认");
    expect(selectionReasonLabel("unknown" as PrimarySelectionReason)).toBe("默认");
  });
});
