// @vitest-environment jsdom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { useStudioPageModels } from "../src/ui/app/useStudioPageModels.js";
import { DashboardStatsGrid } from "../src/ui/dashboard/DashboardStatsGrid.js";
import { ALL_HOSTS_FILTER, emptyLogPage } from "../src/ui/logs/log-utils.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

it("carries a drilldown route into the log route filter and resets it when absent", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), { matches: true, media }));
  const config = (await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"))).toPublicConfig();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/config") return Response.json(config);
    if (url === "/api/health") return Response.json({ time: "synthetic" });
    if (url.startsWith("/api/logs/recent?")) return Response.json(emptyLogPage(200));
    throw new Error(`Unexpected: ${url}`);
  }));
  let models!: ReturnType<typeof useStudioPageModels>;
  function Harness() {
    models = useStudioPageModels({
      currentPage: "logs", configTab: "routes", healthMode: false, pageMode: "logs", onConfigTabChange: () => undefined
    });
    return <output>{models.pageOutlet.logsPage.routeFilter}</output>;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("all");
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", route: "claude", endpoint: "/v1/messages"
    }));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("claude");
    expect(models.pageOutlet.logsPage.endpointFilter).toBe("/v1/messages");
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", route: "primary", status: "error"
    }));
    expect(models.pageOutlet.logsPage.statusFilter).toBe("error");
    expect(models.pageOutlet.logsPage.routeFilter).toBe("primary");
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", route: "compact"
    }));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("compact");
    expect(models.pageOutlet.logsPage.statusFilter).toBe("all");
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", profile_id: "codex-a"
    }));
    expect(models.pageOutlet.logsPage.profileIdFilter).toBe("codex-a");
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", profile_id: null
    }));
    expect(models.pageOutlet.logsPage.profileIdFilter).toBeNull();
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", model: "gpt-a"
    }));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("all");
    expect(models.pageOutlet.logsPage.profileIdFilter).toBeUndefined();
    expect(models.pageOutlet.logsPage.drilldown).toEqual({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", model: "gpt-a"
    });
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", model: null
    }));
    expect(models.pageOutlet.logsPage.drilldown).toEqual({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", model: null
    });
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", searchRecovery: "native_error"
    }));
    expect(models.pageOutlet.logsPage.searchRecoveryFilter).toBe("native_error");
    await act(async () => models.pageOutlet.onLogDrilldown({
      from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", route: "claude"
    }));
    expect(models.pageOutlet.logsPage.searchRecoveryFilter).toBeUndefined();
    expect(models.pageOutlet.logsPage.routeFilter).toBe("claude");
    await act(async () => models.pageOutlet.onSearchRecoveryLogs());
    expect(models.pageOutlet.logsPage.searchRecoveryFilter).toBe("any");
    expect(models.pageOutlet.logsPage.routeFilter).toBe("all");
    await act(async () => models.pageOutlet.onLogRouteFilter("claude"));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("claude");
    expect(models.pageOutlet.logsPage.statusFilter).toBe("all");
    expect(models.pageOutlet.logsPage.searchFilter).toBe("");
    await act(async () => models.pageOutlet.onLogRouteFilter("compact"));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("compact");
    await act(async () => models.pageOutlet.onLogSampleFilter({
      kind: "identity", host: "upstream.example", model: "gpt-a", route: "primary", profile_id: "codex-a"
    }));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("primary");
    expect(models.pageOutlet.logsPage.hostFilter).toBe("upstream.example");
    expect(models.pageOutlet.logsPage.searchFilter).toBe("gpt-a");
    expect(models.pageOutlet.logsPage.profileIdFilter).toBe("codex-a");
    await act(async () => models.pageOutlet.onLogSampleFilter({
      kind: "identity", host: "upstream.example", model: null, route: "claude", profile_id: null
    }));
    expect(models.pageOutlet.logsPage.routeFilter).toBe("claude");
    expect(models.pageOutlet.logsPage.searchFilter).toBe("");
    expect(models.pageOutlet.logsPage.profileIdFilter).toBeNull();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "model", model: "gpt-a" }));
    expect(models.pageOutlet.logsPage.searchFilter).toBe("gpt-a");
    expect(models.pageOutlet.logsPage.profileIdFilter).toBeUndefined();
    expect(models.pageOutlet.logsPage.routeFilter).toBe("all");
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "profile", profile_id: "codex-a" }));
    expect(models.pageOutlet.logsPage.profileIdFilter).toBe("codex-a");
    expect(models.pageOutlet.logsPage.searchFilter).toBe("");
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "profile", profile_id: null }));
    expect(models.pageOutlet.logsPage.profileIdFilter).toBeNull();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "credential", credential: "key-1" }));
    expect(models.pageOutlet.logsPage.keyNameFilter).toBe("key-1");
    expect(models.pageOutlet.logsPage.profileIdFilter).toBeUndefined();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "credential", credential: null }));
    expect(models.pageOutlet.logsPage.keyNameFilter).toBeNull();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "endpoint", endpoint: "/v1/messages" }));
    expect(models.pageOutlet.logsPage.endpointFilter).toBe("/v1/messages");
    expect(models.pageOutlet.logsPage.hostFilter).toBe(ALL_HOSTS_FILTER);
    expect(models.pageOutlet.logsPage.routeFilter).toBe("all");
    expect(models.pageOutlet.logsPage.keyNameFilter).toBeUndefined();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "statusCode", statusCode: 502 }));
    expect(models.pageOutlet.logsPage.statusCodeFilter).toBe(502);
    expect(models.pageOutlet.logsPage.endpointFilter).toBeUndefined();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "outcome", outcome: null }));
    expect(models.pageOutlet.logsPage.outcomeFilter).toBeNull();
    expect(models.pageOutlet.logsPage.statusCodeFilter).toBeUndefined();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "outcome", outcome: "timeout" }));
    expect(models.pageOutlet.logsPage.outcomeFilter).toBe("timeout");
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "errorSummary", errorSummary: "upstream timeout" }));
    expect(models.pageOutlet.logsPage.errorSummaryFilter).toBe("upstream timeout");
    expect(models.pageOutlet.logsPage.outcomeFilter).toBeUndefined();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "scene", scene: "web_search" }));
    expect(models.pageOutlet.logsPage.sceneFilter).toBe("web_search");
    expect(models.pageOutlet.logsPage.errorSummaryFilter).toBeUndefined();
    await act(async () => models.pageOutlet.onLogSampleFilter({ kind: "searchRecovery", searchRecovery: "native_error" }));
    expect(models.pageOutlet.logsPage.searchRecoveryFilter).toBe("native_error");
    expect(models.pageOutlet.logsPage.sceneFilter).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("opens the logs page filtered to the clicked dashboard route count", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpenRouteLogs = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <DashboardStatsGrid
        health={null}
        listen="127.0.0.1:7865"
        logCounts={{ all: 3, primary: 2, compact: 1, claude: 0 }}
        onNavigate={() => undefined}
        onOpenRouteLogs={onOpenRouteLogs}
      />
    ));
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".dashboard-stat-count-button")];
    expect(buttons).toHaveLength(3);
    expect(buttons[0].getAttribute("aria-label")).toBe("查看 Codex 主路由 日志（保留 2 条）");
    await act(async () => { buttons[2].click(); });
    expect(onOpenRouteLogs).toHaveBeenCalledWith("claude");
    await act(async () => { buttons[0].click(); });
    expect(onOpenRouteLogs).toHaveBeenLastCalledWith("primary");
  } finally {
    await act(async () => root.unmount());
  }
});
