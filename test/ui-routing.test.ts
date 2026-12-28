import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  configPathForTab,
  detectConfigTabFromLocation,
  detectPageFromLocation,
  detectStudioLocationFromLocation,
  pagePathForStudioPage,
  subscribePageChanges
} from "../src/ui/routing.js";
import { DashboardStatsGrid } from "../src/ui/dashboard/DashboardStatsGrid.js";
import { planStudioNavigation } from "../src/ui/app/useStudioNavigation.js";
import type { PageMode } from "../src/ui/app-types.js";
import type { ConfigTab } from "../src/ui/config/types.js";
import { CONFIG_TABS } from "../src/ui/config/config-tabs.js";
import { StudioSidebar } from "../src/ui/layout/StudioSidebar.js";

describe("UI routing helpers", () => {
  it("keeps navigation groups while retaining the original labels and status area", () => {
    const markup = renderToStaticMarkup(createElement(StudioSidebar, {
      currentPage: "analytics", onNavigate: vi.fn(), health: null,
      themeMode: "light", onThemeModeChange: vi.fn()
    }));
    expect([...markup.matchAll(/class="sidebar-group-label">([^<]+)</g)].map((match) => match[1]))
      .toEqual(["概况", "观测", "管理"]);
    for (const label of ["总览", "仪表盘", "用量", "日志", "样本概览", "路由", "配置", "健康"]) {
      expect(markup).toContain(`>${label}</button>`);
    }
    expect(markup.indexOf(">日志</button>")).toBeLessThan(markup.indexOf(">路由</button>"));
    expect(markup.match(/aria-current="page"/g)).toHaveLength(1);
    expect(markup).not.toContain("sidebar-health-status");
  });

  it.each([
    ["/health", "", "health"],
    ["/", "#analytics", "analytics"],
    ["/", "#usage", "usage"],
    ["/", "#routes", "routes"],
    ["/", "#config", "config"],
    ["/", "#logs", "logs"],
    ["/", "#logs?route=claude&status=error", "logs"],
    ["/", "#samples?host=api.example.test&q=timeout", "samples"],
    ["/", "#analytics?ignored=1", "analytics"],
    ["/", "#samples", "samples"],
    ["/config/profiles", "", "config"],
    ["/config/routes", "", "config"],
    ["/config/model", "", "config"],
    ["/config/logging", "", "config"],
    ["/config/preview", "", "routes"],
    ["/config/preview/", "", "routes"],
    ["/config/portable", "", "config"],
    ["/", "", "dashboard"],
    ["/", "#unknown", "dashboard"]
  ] satisfies Array<[string, string, PageMode]>)(
    "detects %s%s as %s",
    (pathname, hash, expected) => {
      expect(detectPageFromLocation({ pathname, hash })).toBe(expected);
    }
  );

  it("builds stable studio page paths", () => {
    expect(pagePathForStudioPage("dashboard")).toBe("/");
    expect(pagePathForStudioPage("analytics")).toBe("/#analytics");
    expect(pagePathForStudioPage("usage")).toBe("/#usage");
    expect(pagePathForStudioPage("routes")).toBe("/#routes");
    expect(pagePathForStudioPage("config")).toBe("/config/profiles");
    expect(pagePathForStudioPage("config", "routes")).toBe("/config/routes");
    expect(pagePathForStudioPage("logs")).toBe("/#logs");
    expect(pagePathForStudioPage("samples")).toBe("/#samples");
    expect(pagePathForStudioPage("health")).toBe("/health");
  });

  it("plans navigation without losing the current config tab or browser history", () => {
    const routesState = {
      pageMode: "config" as const,
      currentPage: "config" as const,
      configTab: "routes" as const
    };

    const repeated = planStudioNavigation(routesState, { type: "page", page: "config" });
    expect(repeated).toEqual({ state: routesState, pushPath: null });
    expect(repeated.state).toBe(routesState);

    const logs = planStudioNavigation(routesState, { type: "page", page: "logs" });
    expect(logs).toEqual({
      state: { pageMode: "logs", currentPage: "logs", configTab: "routes" },
      pushPath: "/#logs"
    });

    expect(planStudioNavigation(logs.state, { type: "page", page: "config" })).toEqual({
      state: { pageMode: "config", currentPage: "config", configTab: "routes" },
      pushPath: "/config/routes"
    });

    const modelTab = planStudioNavigation(routesState, { type: "tab", configTab: "model" });
    expect(modelTab).toEqual({
      state: { pageMode: "config", currentPage: "config", configTab: "model" },
      pushPath: "/config/model"
    });
    expect(planStudioNavigation(modelTab.state, { type: "tab", configTab: "model" })).toEqual({
      state: modelTab.state,
      pushPath: null
    });

    expect(planStudioNavigation(routesState, {
      type: "location",
      pageMode: "logs",
      configTab: "profiles"
    })).toEqual({
      state: { pageMode: "logs", currentPage: "logs", configTab: "routes" },
      pushPath: null
    });
  });

  it.each([
    ["profiles", "/config/profiles"],
    ["routes", "/config/routes"],
    ["model", "/config/model"],
    ["search", "/config/search"],
    ["logging", "/config/logging"],
    ["portable", "/config/portable"]
  ] satisfies Array<[ConfigTab, string]>) (
    "maps the %s config tab to its canonical path",
    (tab, expectedPath) => {
      expect(configPathForTab(tab)).toBe(expectedPath);
      expect(detectConfigTabFromLocation({ pathname: expectedPath, hash: "" })).toBe(tab);
      expect(detectStudioLocationFromLocation({ pathname: expectedPath, hash: "" })).toEqual({
        pageMode: "config",
        configTab: tab
      });
    }
  );

  it("keeps six config tabs and resolves old preview bookmarks to the routes workspace", () => {
    expect(CONFIG_TABS.map((tab) => tab.label)).toEqual([
      "档案", "连接与路由", "模型", "搜索回退", "日志存储", "备份与迁移"
    ]);
    const location = detectStudioLocationFromLocation({ pathname: "/config/preview", hash: "" });
    expect(location).toEqual({ pageMode: "routes", configTab: "profiles" });
    expect(planStudioNavigation({ pageMode: "config", currentPage: "config", configTab: "model" }, {
      type: "location", ...location
    })).toEqual({
      state: { pageMode: "routes", currentPage: "routes", configTab: "model" },
      pushPath: null
    });
  });

  it("keeps the legacy config hash and incomplete config paths on the profiles tab", () => {
    expect(detectStudioLocationFromLocation({ pathname: "/", hash: "#config" })).toEqual({
      pageMode: "config",
      configTab: "profiles"
    });
    expect(detectStudioLocationFromLocation({ pathname: "/config", hash: "" })).toEqual({
      pageMode: "config",
      configTab: "profiles"
    });
    expect(detectStudioLocationFromLocation({ pathname: "/config/unknown", hash: "" })).toEqual({
      pageMode: "config",
      configTab: "profiles"
    });
  });

  it("notifies mounted pages when browser location changes", () => {
    let location = { pathname: "/", hash: "" };
    const listeners = new Map<string, Array<() => void>>();
    const addEventListener = vi.fn((type: string, listener: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    });
    const removeEventListener = vi.fn((type: string, listener: () => void) => {
      listeners.set(type, (listeners.get(type) ?? []).filter((candidate) => candidate !== listener));
    });
    const observed: PageMode[] = [];
    const observedTabs: ConfigTab[] = [];

    const unsubscribe = subscribePageChanges((page, configTab) => {
      observed.push(page);
      observedTabs.push(configTab);
    }, {
      getLocation: () => location,
      addEventListener,
      removeEventListener
    });

    location = { pathname: "/", hash: "#routes" };
    for (const listener of listeners.get("hashchange") ?? []) {
      listener();
    }

    location = { pathname: "/config/model", hash: "" };
    for (const listener of listeners.get("popstate") ?? []) {
      listener();
    }

    location = { pathname: "/health", hash: "" };
    for (const listener of listeners.get("popstate") ?? []) {
      listener();
    }

    unsubscribe();
    location = { pathname: "/", hash: "#logs" };
    for (const listener of listeners.get("hashchange") ?? []) {
      listener();
    }

    expect(addEventListener).toHaveBeenCalledWith("hashchange", expect.any(Function));
    expect(addEventListener).toHaveBeenCalledWith("popstate", expect.any(Function));
    expect(removeEventListener).toHaveBeenCalledWith("hashchange", expect.any(Function));
    expect(removeEventListener).toHaveBeenCalledWith("popstate", expect.any(Function));
    expect(observed).toEqual(["routes", "config", "health"]);
    expect(observedTabs).toEqual(["profiles", "model", "profiles"]);
  });

  it("points the dashboard health link at a location the router resolves", () => {
    // "/#health" is not a route the hash table accepts, so the old link left a
    // junk fragment in the address bar and kept the user on the dashboard.
    const markup = renderToStaticMarkup(createElement(DashboardStatsGrid, {
      health: null,
      listen: "127.0.0.1:7865",
      onNavigate: () => undefined,
      logCounts: { all: 0, primary: 0, compact: 0, claude: 0 }
    }));
    const href = /class="dashboard-health-summary-link" href="([^"]+)"/.exec(markup)?.[1];

    expect(href).toBe("/health");
    expect(detectPageFromLocation({ pathname: href!, hash: "" })).toBe("health");
    expect(markup).toContain('aria-label="复制 OpenAI 端点"');
    expect(markup).toContain('aria-label="复制 Claude 端点"');
    expect(markup).toContain("http://127.0.0.1:7865/anthropic");
    expect(markup).not.toContain("全部上游可用");
  });
});
