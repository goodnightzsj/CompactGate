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
