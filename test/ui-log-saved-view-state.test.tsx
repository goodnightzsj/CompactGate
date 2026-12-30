// @vitest-environment jsdom
import { useState } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogSavedViews } from "../src/ui/logs/LogSavedViews.js";
import type { LogFilterState } from "../src/ui/logs/log-filter-url.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import {
  createLogSavedView,
  LOG_VIEWS_STORAGE_KEY,
  readLogViews,
  serializeLogViews,
  writeLogViews
} from "../src/ui/logs/log-views.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.localStorage.clear();
});

describe("LogSavedViews active state", () => {
  it("marks the matching view active and lets a modified view be updated in place", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const saved = createLogSavedView("错误", {
      route: "all",
      status: "error",
      host: ALL_HOSTS_FILTER,
      search: ""
    }, 1);
    writeLogViews([saved]);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      expect(container.querySelector(".logs-saved-view.is-active")).toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>(".logs-saved-view-apply")!.click());
      expect(container.querySelector(".logs-saved-view")?.className).toBe("logs-saved-view is-active");
      expect(container.querySelector<HTMLButtonElement>(".logs-saved-view-apply")?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector(".logs-saved-view-update")).toBeNull();

      await act(async () => container.querySelector<HTMLButtonElement>("[data-change]")!.click());
      expect(container.querySelector(".logs-saved-view")?.className).toBe("logs-saved-view is-modified");
      const update = container.querySelector<HTMLButtonElement>(".logs-saved-view-update")!;
      expect(update.textContent).toBe("更新");
      expect(update.getAttribute("aria-label")).toBe("用当前筛选更新视图 错误");
      await act(async () => update.click());
      expect(container.querySelector(".logs-saved-view")?.className).toBe("logs-saved-view is-active");
      expect(container.querySelector(".logs-saved-view-update")).toBeNull();
      expect(readLogViews()[0].filters.search).toBe("timeout");

      await act(async () => container.querySelector<HTMLButtonElement>(".logs-saved-view-save")!.click());
      const input = container.querySelector<HTMLInputElement>(".logs-saved-view-input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "错误");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        container.querySelector<HTMLFormElement>(".logs-saved-view-form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      const stored = JSON.parse(window.localStorage.getItem(LOG_VIEWS_STORAGE_KEY) ?? "[]") as Array<{ id: string }>;
      expect(stored).toHaveLength(1);
      expect(stored[0].id).toBe(saved.id);
      expect(readLogViews()[0].filters.search).toBe("timeout");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renames a saved view in place and rejects duplicate names", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const errorView = createLogSavedView("错误", {
      route: "all",
      status: "error",
      host: ALL_HOSTS_FILTER,
      search: ""
    }, 11);
    const slowView = createLogSavedView("慢请求", {
      route: "all",
      status: "all",
      host: ALL_HOSTS_FILTER,
      search: "",
      minDurationMs: 5000
    }, 12);
    writeLogViews([errorView, slowView]);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const setValue = async (input: HTMLInputElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="重命名视图 错误"]')!.click());
      let input = container.querySelector<HTMLInputElement>(".logs-saved-view-rename-form input")!;
      expect(input.value).toBe("错误");

      await setValue(input, "慢请求");
      await act(async () => {
        container.querySelector<HTMLFormElement>(".logs-saved-view-rename-form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(container.querySelector(".logs-saved-view-error")?.textContent).toBe("已存在同名视图。");
      expect(readLogViews().map((view) => view.name)).toEqual(["错误", "慢请求"]);

      input = container.querySelector<HTMLInputElement>(".logs-saved-view-rename-form input")!;
      await setValue(input, "  错误 2  ");
      await act(async () => {
        container.querySelector<HTMLFormElement>(".logs-saved-view-rename-form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(container.querySelector(".logs-saved-view-rename-form")).toBeNull();
      expect(readLogViews().map((view) => ({ id: view.id, name: view.name }))).toEqual([
        { id: errorView.id, name: "错误 2" },
        { id: slowView.id, name: "慢请求" }
      ]);
      expect([...container.querySelectorAll(".logs-saved-view-apply")].map((button) => button.textContent)).toEqual(["错误 2", "慢请求"]);

      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="重命名视图 慢请求"]')!.click());
      const renameInput = container.querySelector<HTMLInputElement>(".logs-saved-view-rename-form input")!;
      await act(async () => {
        renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(container.querySelector(".logs-saved-view-rename-form")).toBeNull();
      expect(container.querySelectorAll(".logs-saved-view")).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("tracks a view applied from outside the saved-view controls", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const saved = createLogSavedView("超时", {
      route: "all",
      status: "all",
      host: ALL_HOSTS_FILTER,
      search: "timeout"
    }, 2);
    writeLogViews([saved]);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ExternalHarness filters={saved.filters} />));
      await act(async () => container.querySelector<HTMLButtonElement>("[data-apply]")!.click());
      expect(container.querySelector(".logs-saved-view")?.className).toBe("logs-saved-view is-active");
      await act(async () => container.querySelector<HTMLButtonElement>("[data-change]")!.click());
      expect(container.querySelector(".logs-saved-view")?.className).toBe("logs-saved-view is-modified");
      expect(container.querySelector(".logs-saved-view-update")?.getAttribute("aria-label")).toBe("用当前筛选更新视图 超时");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("exports saved views as JSON and imports or rejects view files", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const saved = createLogSavedView("错误", {
      route: "all",
      status: "error",
      host: ALL_HOSTS_FILTER,
      search: ""
    }, 7);
    writeLogViews([saved]);
    const createObjectURL = vi.fn((_blob: Blob) => "blob:views");
    const revokeObjectURL = vi.fn((_url: string) => undefined);
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    let downloadedName = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => container.querySelector<HTMLButtonElement>(".logs-saved-view-export")!.click());
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:views");
      expect(downloadedName).toMatch(/^compactgate-log-views-.*\.json$/);
      expect(container.querySelector(".logs-saved-view-feedback")?.textContent).toBe("已导出 1 个日志视图。");

      const importInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const imported = serializeLogViews([
        createLogSavedView("慢请求", {
          route: "all",
          status: "all",
          host: ALL_HOSTS_FILTER,
          search: "",
          minDurationMs: 5000
        }, 8),
        createLogSavedView("错误", {
          route: "all",
          status: "normal",
          host: ALL_HOSTS_FILTER,
          search: ""
        }, 9)
      ]);
      const importFile = async (text: string) => {
        Object.defineProperty(importInput, "files", {
          configurable: true,
          value: [{ text: async () => text }]
        });
        await act(async () => {
          importInput.dispatchEvent(new Event("change", { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      };
      await importFile(imported);
      expect(readLogViews()).toHaveLength(2);
      expect(readLogViews().find((view) => view.name === "错误")?.filters.status).toBe("normal");
      expect(container.querySelector(".logs-saved-view-feedback")?.textContent).toBe("已导入 1 个新视图，覆盖 1 个同名视图。");

      await importFile("{not json");
      expect(container.querySelector(".logs-saved-view-feedback")?.textContent).toBe("导入视图失败：导入文件不是有效的 JSON。");
      expect(container.querySelector(".logs-saved-view-feedback")?.getAttribute("role")).toBe("alert");
      expect(readLogViews()).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

function ExternalHarness({ filters: initial }: { filters: LogFilterState }) {
  const [filters, setFilters] = useState<LogFilterState>({
    route: "all",
    status: "all",
    host: ALL_HOSTS_FILTER,
    search: ""
  });
  return (
    <>
      <button data-apply type="button" onClick={() => setFilters(initial)}>apply</button>
      <button data-change type="button" onClick={() => setFilters((current) => ({ ...current, search: "timeout 2" }))}>change</button>
      <LogSavedViews filters={filters} hasActiveFilters onApply={(view) => setFilters(view.filters)} />
    </>
  );
}

function Harness() {
  const [filters, setFilters] = useState<LogFilterState>({
    route: "all",
    status: "all",
    host: ALL_HOSTS_FILTER,
    search: ""
  });
  return (
    <>
      <button
        data-change
        type="button"
        onClick={() => setFilters((current) => ({ ...current, search: "timeout" }))}
      >
        change
      </button>
      <LogSavedViews
        filters={filters}
        hasActiveFilters
        onApply={(view) => setFilters(view.filters)}
      />
    </>
  );
}
