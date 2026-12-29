import { describe, expect, it } from "vitest";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import {
  createLogSavedView,
  mergeImportedLogViews,
  parseLogViewsImport,
  serializeLogViews
} from "../src/ui/logs/log-views.js";

const baseFilters = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };

describe("saved log view export and import", () => {
  it("round-trips a versioned export document", () => {
    const view = createLogSavedView("错误", { ...baseFilters, status: "error", search: "timeout" }, 1);
    const raw = serializeLogViews([view], new Date("2026-12-30T00:00:00.000Z"));
    const document = JSON.parse(raw) as { version: number; exported_at: string; views: unknown[] };
    expect(document.version).toBe(1);
    expect(document.exported_at).toBe("2026-12-30T00:00:00.000Z");
    expect(document.views).toHaveLength(1);
    const parsed = parseLogViewsImport(raw);
    expect(parsed.skipped).toBe(0);
    expect(parsed.views).toHaveLength(1);
    expect(parsed.views[0]).toMatchObject({ id: view.id, name: "错误" });
    expect(parsed.views[0].filters).toMatchObject({ status: "error", search: "timeout" });
  });

  it("accepts bare arrays and counts invalid entries", () => {
    const view = createLogSavedView("慢请求", { ...baseFilters, minDurationMs: 5000 }, 2);
    const parsed = parseLogViewsImport(JSON.stringify([view, { name: "", filters: {} }, null]));
    expect(parsed.views).toHaveLength(1);
    expect(parsed.views[0].name).toBe("慢请求");
    expect(parsed.skipped).toBe(2);
  });

  it("rejects invalid JSON and documents without a view list", () => {
    expect(() => parseLogViewsImport("{not json")).toThrow("导入文件不是有效的 JSON。");
    expect(() => parseLogViewsImport(JSON.stringify({ version: 1 }))).toThrow("导入文件缺少视图列表。");
  });

  it("merges by name, keeps existing ids and avoids id collisions", () => {
    const existing = createLogSavedView("错误", { ...baseFilters, status: "error" }, 3);
    const sameName = createLogSavedView("错误", { ...baseFilters, status: "normal" }, 4);
    const collision = { ...createLogSavedView("慢请求", { ...baseFilters, minDurationMs: 5000 }, 5), id: existing.id };
    const added = createLogSavedView("端点", { ...baseFilters, endpoint: "/responses" }, 6);
    const result = mergeImportedLogViews([existing], [sameName, collision, added]);
    expect(result.added).toBe(2);
    expect(result.replaced).toBe(1);
    expect(result.views).toHaveLength(3);
    expect(result.views[0]).toMatchObject({ id: existing.id, name: "错误" });
    expect(result.views[0].filters.status).toBe("normal");
    expect(result.views[1]).toMatchObject({ id: `${existing.id}-imported-1`, name: "慢请求" });
    expect(result.views[2]).toMatchObject({ id: added.id, name: "端点" });
    expect(result.views[2].filters.endpoint).toBe("/responses");
  });
});
