// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER, emptyLogPage, fetchLogPage, mergeLiveLogPage, replayLiveLogEvents } from "../src/ui/logs/log-utils.js";
import { logFilterHash, logFiltersToQuery, readLogFiltersFromHash } from "../src/ui/logs/log-filter-url.js";
import { logViewSummary, sanitizeLogFilters } from "../src/ui/logs/log-views.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

function log(id: string, overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: id, sequence: 5, time: "2026-12-28T00:00:00Z", completed_at: "2026-12-28T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "gpt-src",
    target_model: "gpt-a", response_model: "gpt-a", response_model_source: "upstream", status: 200, duration_ms: 10,
    first_token_ms: 5, input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null, claude_scene: null,
    profile_id: null, profile_name: null,
    ...overrides
  } as RequestLogEntry;
}

function logsProps(logs: RequestLogEntry[], overrides: Partial<ComponentProps<typeof LogsPage>> = {}): ComponentProps<typeof LogsPage> {
  return {
    logs, logCounts: { all: logs.length, primary: logs.length, compact: 0, claude: 0 },
    providerCounts: { all: logs.length, openai: logs.length, claude: 0 },
    statusCounts: { all: logs.length, normal: logs.length, error: 0 },
    totalLogCount: logs.length, allLogCount: logs.length, hostOptions: [],
    hasMoreLogs: false, isLoadingLogs: false, isLoadingMoreLogs: false, hasStaleLogs: false,
    routeFilter: "all", statusFilter: "all", hostFilter: ALL_HOSTS_FILTER, searchFilter: "", error: null,
    onDrilldownChange: noop, onRouteFilterChange: noop, onStatusFilterChange: noop, onHostFilterChange: noop,
    onSearchFilterChange: noop, onLoadMore: noop, onRetryLogs: noop, onOpenSamples: noop,
    ...overrides
  };
}

function stubEnv() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
}

// mergeLiveLogPage / replayLiveLogEvents positional slots before the profile
// filter: route, status, host, search, operation, drilldown, responseModel,
// keyName, minDuration, maxDuration, outcome, endpoint, statusCode,
// errorSummary, minFirstToken, maxFirstToken, minPostFirstToken,
// maxPostFirstToken, minGenerationTps, maxGenerationTps, searchRecovery, scene.
const LIVE_ARGS = [
  "all", "all", ALL_HOSTS_FILTER, "", "insert",
  undefined, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined
] as const;

describe("log profile filter", () => {
  it("matches live rows by recorded profile and matches the unrecorded group for null", () => {
    const filtered = (entry: RequestLogEntry, profileId: string | null) =>
      mergeLiveLogPage(emptyLogPage(10), entry, ...LIVE_ARGS, profileId).logs.map((row) => row.request_id);
    const alpha = log("alpha", { profile_id: "profile-a", profile_name: "Alpha" });
    const beta = log("beta", { profile_id: "profile-b", profile_name: "Beta" });
    const legacy = log("legacy", { profile_id: null, profile_name: null });
    expect(filtered(alpha, "profile-a")).toEqual(["alpha"]);
    expect(filtered(beta, "profile-a")).toEqual([]);
    expect(filtered(legacy, "profile-a")).toEqual([]);
    expect(filtered(legacy, null)).toEqual(["legacy"]);
    expect(filtered(alpha, null)).toEqual([]);

    const replayed = replayLiveLogEvents(
      emptyLogPage(10),
      [
        { operation: "insert", entry: alpha },
        { operation: "insert", entry: beta },
        { operation: "insert", entry: legacy }
      ],
      "all", "all", ALL_HOSTS_FILTER, "",
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      "profile-a"
    );
    expect(replayed.logs.map((entry) => entry.request_id)).toEqual(["alpha"]);
  });

  it("offers configured profile choices, shows the chip and clears from the chip", async () => {
    stubEnv();
    const onProfileIdFilterChange = vi.fn();
    const profileOptions = [
      { value: "profile-a", label: "Alpha", meta: "Codex" },
      { value: "profile-c", label: "Claude A", meta: "Claude" }
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<LogsPage {...logsProps([log("row-1", { profile_id: "profile-a", profile_name: "Alpha" })], {
          onProfileIdFilterChange, profileOptions
        })} />);
      });
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="档案：全部档案"]')!;
      expect(trigger).not.toBeNull();
      await act(async () => { trigger.click(); });
      const options = [...document.body.querySelectorAll<HTMLButtonElement>(".custom-select-option")];
      expect(options.map((option) => option.querySelector("strong")?.textContent)).toEqual([
        "全部档案", "Alpha", "Claude A", "未记录档案"
      ]);
      await act(async () => { options[1].click(); });
      expect(onProfileIdFilterChange).toHaveBeenCalledWith("profile-a");
    } finally {
      await act(async () => root.unmount());
    }

    const second = document.createElement("div");
    document.body.append(second);
    const filteredRoot = createRoot(second);
    try {
      await act(async () => {
        filteredRoot.render(<LogsPage {...logsProps([log("row-2", { profile_id: "profile-a", profile_name: "Alpha" })], {
          profileIdFilter: "profile-a",
          profileOptions,
          onProfileIdFilterChange
        })} />);
      });
      expect(second.querySelector(".logs-filter-options summary")?.textContent).toContain("档案：Alpha");
      const chip = second.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除档案筛选"]')!;
      expect(chip.textContent).toBe("档案：Alpha ×");
      await act(async () => { chip.click(); });
      expect(onProfileIdFilterChange).toHaveBeenLastCalledWith(undefined);
    } finally {
      await act(async () => filteredRoot.unmount());
    }

    const third = document.createElement("div");
    document.body.append(third);
    const unrecordedRoot = createRoot(third);
    try {
      await act(async () => {
        unrecordedRoot.render(<LogsPage {...logsProps([log("row-3")], {
          profileIdFilter: null,
          onProfileIdFilterChange
        })} />);
      });
      expect(third.querySelector(".logs-filter-options summary")?.textContent).toContain("档案：未记录档案");
      const chip = third.querySelector<HTMLButtonElement>('.logs-filter-chips button[aria-label="移除档案筛选"]')!;
      expect(chip.textContent).toBe("档案：未记录档案 ×");
    } finally {
      await act(async () => unrecordedRoot.unmount());
    }
  });

  it("sends profile_id to the logs API and round-trips through URL filters and saved views", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(emptyLogPage(10))));
    await fetchLogPage({
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "",
      profileId: "profile-a", limit: 10, offset: 0
    });
    const params = new URL(String(fetcher.mock.calls[0][0]), "http://localhost").searchParams;
    expect(params.get("profile_id")).toBe("profile-a");

    const filters = {
      route: "claude" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "", profileId: "profile-c"
    };
    expect(logFiltersToQuery(filters)).toBe("route=claude&profile_id=profile-c");
    expect(readLogFiltersFromHash(logFilterHash(filters, "#logs")!)).toEqual(filters);
    expect(readLogFiltersFromHash("#logs?profile_id=")).toEqual({
      route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "", profileId: null
    });
    expect(sanitizeLogFilters({ ...filters, profileId: 7 }).profileId).toBeUndefined();
    expect(sanitizeLogFilters(filters).profileId).toBe("profile-c");
    expect(logViewSummary(filters)).toContain("档案：profile-c");
    expect(logViewSummary({ ...filters, profileId: null })).toContain("档案：未记录档案");
  });

  it("shows the profile in the log detail and filters by the same profile", async () => {
    stubEnv();
    const onFilterProfileId = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<LogDetailPanel entry={log("detail-profile", {
          profile_id: "profile-a", profile_name: "Alpha"
        })} onFilterProfileId={onFilterProfileId} />);
      });
      expect(host.textContent).toContain("档案");
      expect(host.textContent).toContain("Alpha");
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="筛选同档案 Alpha"]')!;
      expect(button.textContent).toBe("筛同档案");
      await act(async () => { button.click(); });
      expect(onFilterProfileId).toHaveBeenCalledWith("profile-a");
    } finally {
      await act(async () => root.unmount());
    }

    const plain = document.createElement("div");
    document.body.append(plain);
    const plainRoot = createRoot(plain);
    try {
      await act(async () => {
        plainRoot.render(<LogDetailPanel entry={log("detail-plain")} onFilterProfileId={onFilterProfileId} />);
      });
      expect(plain.querySelector(".log-detail-fields")?.textContent).toContain("档案");
      const button = plain.querySelector<HTMLButtonElement>('button[aria-label="筛选同档案 未记录档案"]')!;
      expect(button).not.toBeNull();
      await act(async () => { button.click(); });
      expect(onFilterProfileId).toHaveBeenLastCalledWith(null);
    } finally {
      await act(async () => plainRoot.unmount());
    }
  });
});
