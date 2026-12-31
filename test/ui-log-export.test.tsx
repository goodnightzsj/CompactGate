// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import {
  buildLogExportDocument,
  collectLogPages,
  LOG_CSV_HEADER,
  logCsvFilename,
  logExportFilename,
  serializeLogCsv,
  serializeLogExport,
  type LogExportFilters
} from "../src/ui/logs/log-export.js";
import * as logExport from "../src/ui/logs/log-export.js";
import type { RequestLogEntry, RequestLogPage } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
});

function log(id: string): RequestLogEntry {
  return {
    request_id: id, sequence: 5, time: "2026-12-27T00:00:00Z", completed_at: "2026-12-27T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: "summary-marker", incoming_request_body: "body-marker",
    upstream_request_body: "body-marker", upstream_response_body: "body-marker", client_response_body: null,
    body_status: "present", compact_response_normalized: false, compact_response_normalize_reason: null,
    compact_response_synthetic_source: null, source_model: "gpt-src", target_model: "gpt-a", response_model: "gpt-a",
    response_model_source: "upstream", status: 200, duration_ms: 10, first_token_ms: 5, input_tokens: 1,
    output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null, cache_read_input_tokens: null,
    cache_creation_input_tokens: null, reasoning_tokens: null, additive_cached_input_tokens: false,
    additive_cached_output_tokens: false, total_tokens: 2, upstream_host: "upstream.example",
    user_agent: "user-agent-marker", key_name: "key-marker", error_summary: "error-marker",
    capture_path: "/tmp/capture-marker.json", capture_status: "none", decision_trace: null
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

describe("log diagnostics export", () => {
  const filters: LogExportFilters = {
    route: "primary",
    status: "error",
    host: "upstream.example",
    search: "gpt",
    responseModel: "gpt-a"
  };

  it("serializes only the whitelisted diagnostics fields with filters and timestamp", () => {
    const now = new Date("2026-12-27T12:34:56.789Z");
    const text = serializeLogExport([log("row-1")], filters, now);
    for (const marker of ["body-marker", "user-agent-marker", "key-marker", "error-marker", "capture-marker", "summary-marker"]) {
      expect(text).not.toContain(marker);
    }
    const doc = JSON.parse(text);
    expect(doc).toMatchObject({
      version: 1,
      exported_at: "2026-12-27T12:34:56.789Z",
      filters,
      count: 1,
      entries: [{ version: 1, request: { request_id: "row-1" } }]
    });
    expect(buildLogExportDocument([log("a"), log("b")], filters, now).count).toBe(2);
    expect(logExportFilename(now)).toBe("compactgate-logs-2026-12-27T12-34-56-789Z.json");
  });

  it("serializes the same whitelist as CSV with header, quoting and filename", () => {
    const now = new Date("2026-12-27T12:34:56.789Z");
    const row = log("row-1");
    row.path = '/v1/responses,"quoted"';
    const text = serializeLogCsv([row], now);
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.slice(1).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(LOG_CSV_HEADER.join(","));
    expect(lines[1]).toContain('row-1,2026-12-27T00:00:00Z,2026-12-27T00:00:01Z,POST,"/v1/responses,""quoted""",/responses,primary');
    expect(lines[1]).toContain(',gpt-src,gpt-a,gpt-a,upstream,,upstream.example,1,1,,,,,,2');
    for (const marker of ["body-marker", "user-agent-marker", "key-marker", "error-marker", "capture-marker", "summary-marker"]) {
      expect(text).not.toContain(marker);
    }
    expect(logCsvFilename(now)).toBe("compactgate-logs-2026-12-27T12-34-56-789Z.csv");
  });

  it("downloads the loaded window from the logs page and stays disabled when empty", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("scrollTo", noop);
    const createObjectURL = vi.fn((_blob: Blob) => "blob:mock");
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
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1")], {
        hostFilter: "upstream.example",
        searchFilter: "gpt",
        responseModelFilter: "gpt-a"
      })} />); });
      const button = container.querySelector<HTMLButtonElement>(".logs-export-json")!;
      expect(button.textContent).toBe("导出 JSON");
      expect(button.disabled).toBe(false);
      await act(async () => { button.click(); });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock");
      expect(downloadedName).toMatch(/^compactgate-logs-.*\.json$/);
      const csvButton = container.querySelector<HTMLButtonElement>(".logs-export-csv")!;
      expect(csvButton.textContent).toBe("导出 CSV");
      expect(csvButton.disabled).toBe(false);
      await act(async () => { csvButton.click(); });
      expect(createObjectURL).toHaveBeenCalledTimes(2);
      expect(downloadedName).toMatch(/^compactgate-logs-.*\.csv$/);
    } finally {
      await act(async () => root.unmount());
    }
    const empty = document.createElement("div");
    document.body.append(empty);
    const emptyRoot = createRoot(empty);
    try {
      await act(async () => { emptyRoot.render(<LogsPage {...logsProps([])} />); });
      expect(empty.querySelector<HTMLButtonElement>(".logs-export-json")!.disabled).toBe(true);
      expect(empty.querySelector<HTMLButtonElement>(".logs-export-csv")!.disabled).toBe(true);
    } finally {
      await act(async () => emptyRoot.unmount());
    }
  });

  it("collects every matching page through the cursor and stops at the row cap", async () => {
    const page = (logs: RequestLogEntry[], hasMore: boolean, next: number | null, total = 3): RequestLogPage => ({
      logs, limit: 2, offset: 0, total, all_total: total, has_more: hasMore, next_before_sequence: next,
      counts: { all: total, primary: total, compact: 0, claude: 0 },
      provider_counts: { all: total, openai: total, claude: 0 },
      status_counts: { all: total, normal: total, error: 0 },
      host_counts: []
    });
    const calls: Array<number | undefined> = [];
    const progress: number[] = [];
    const fetched = [page([log("a"), log("b")], true, 10), page([log("c")], false, null)];
    const result = await collectLogPages(
      async (beforeSequence) => { calls.push(beforeSequence); return fetched.shift()!; },
      { onProgress: (loaded) => progress.push(loaded) }
    );
    expect(calls).toEqual([undefined, 10]);
    expect(result.entries.map((entry) => entry.request_id)).toEqual(["a", "b", "c"]);
    expect(result).toMatchObject({ truncated: false, total: 3 });
    expect(progress).toEqual([2, 3]);

    const capped = await collectLogPages(async () => page([log("a"), log("b")], true, 10, 5), { maxRows: 2 });
    expect(capped.entries.map((entry) => entry.request_id)).toEqual(["a", "b"]);
    expect(capped).toMatchObject({ truncated: true, total: 5 });

    let stuckCalls = 0;
    const stuck = await collectLogPages(async () => {
      stuckCalls += 1;
      return page([log(`r${stuckCalls}`)], true, 10, 5);
    }, { maxRows: 10 });
    expect(stuckCalls).toBe(2);
    expect(stuck).toMatchObject({ truncated: true, total: 5 });
  });

  it("exports every matching page as CSV from the logs page and reports progress", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("scrollTo", noop);
    const createObjectURL = vi.fn((_blob: Blob) => "blob:mock");
    const revokeObjectURL = vi.fn((_url: string) => undefined);
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    let downloadedName = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });
    const pagePayload = (logs: RequestLogEntry[], hasMore: boolean, next: number | null) => ({
      logs, limit: 200, offset: 0, total: 2, all_total: 2, has_more: hasMore, next_before_sequence: next,
      counts: { all: 2, primary: 2, compact: 0, claude: 0 },
      provider_counts: { all: 2, openai: 2, claude: 0 },
      status_counts: { all: 2, normal: 2, error: 0 },
      host_counts: []
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("before_sequence=10")) return Response.json(pagePayload([log("row-2")], false, null));
      return Response.json(pagePayload([log("row-1")], true, 10));
    });
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<LogsPage {...logsProps([log("row-1")], {
          hasMoreLogs: true,
          totalLogCount: 2,
          searchFilter: "gpt",
          hostFilter: "upstream.example"
        })} />);
      });
      const button = container.querySelector<HTMLButtonElement>(".logs-export-all-csv")!;
      expect(button.textContent).toBe("导出全部 CSV");
      expect(button.disabled).toBe(false);
      await act(async () => { button.click(); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const firstUrl = String(fetchMock.mock.calls[0][0]);
      expect(firstUrl).toContain("/api/logs/recent?");
      expect(firstUrl).toContain("limit=200");
      expect(firstUrl).toContain("search=gpt");
      expect(firstUrl).toContain("host=upstream.example");
      expect(firstUrl).not.toContain("before_sequence");
      const secondUrl = String(fetchMock.mock.calls[1][0]);
      expect(secondUrl).toContain("before_sequence=10");
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(downloadedName).toMatch(/^compactgate-logs-.*\.csv$/);
      const notice = container.querySelector(".logs-export-notice span");
      expect(notice?.getAttribute("role")).toBe("status");
      expect(notice?.textContent).toBe("已导出全部 2 条。");
      await act(async () => { container.querySelector<HTMLButtonElement>(".logs-export-notice button")!.click(); });
      expect(container.querySelector(".logs-export-notice")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("exports every matching page as diagnostics JSON with the active filters", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("scrollTo", noop);
    const createObjectURL = vi.fn((_blob: Blob) => "blob:mock");
    const revokeObjectURL = vi.fn((_url: string) => undefined);
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    let downloadedName = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });
    const downloadSpy = vi.spyOn(logExport, "downloadLogExport");
    const pagePayload = (logs: RequestLogEntry[], hasMore: boolean, next: number | null) => ({
      logs, limit: 200, offset: 0, total: 2, all_total: 2, has_more: hasMore, next_before_sequence: next,
      counts: { all: 2, primary: 2, compact: 0, claude: 0 },
      provider_counts: { all: 2, openai: 2, claude: 0 },
      status_counts: { all: 2, normal: 2, error: 0 },
      host_counts: []
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("before_sequence=10")) return Response.json(pagePayload([log("row-2")], false, null));
      return Response.json(pagePayload([log("row-1")], true, 10));
    });
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<LogsPage {...logsProps([log("row-1")], {
          hasMoreLogs: true,
          totalLogCount: 2,
          searchFilter: "gpt",
          hostFilter: "upstream.example"
        })} />);
      });
      const button = container.querySelector<HTMLButtonElement>(".logs-export-all-json")!;
      expect(button.textContent).toBe("导出全部 JSON");
      expect(button.disabled).toBe(false);
      await act(async () => { button.click(); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1][0])).toContain("before_sequence=10");
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(downloadSpy.mock.calls[0][0].map((entry) => entry.request_id)).toEqual(["row-1", "row-2"]);
      expect(downloadSpy.mock.calls[0][1]).toMatchObject({ search: "gpt", host: "upstream.example" });
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(downloadedName).toMatch(/^compactgate-logs-.*\.json$/);
      const notice = container.querySelector(".logs-export-notice span");
      expect(notice?.getAttribute("role")).toBe("status");
      expect(notice?.textContent).toBe("已导出全部 2 条。");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("disables export-all when every row is loaded and reports failures", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", Observer);
    vi.stubGlobal("scrollTo", noop);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<LogsPage {...logsProps([log("row-1")])} />); });
      const disabled = container.querySelector<HTMLButtonElement>(".logs-export-all-csv")!;
      expect(disabled.disabled).toBe(true);
      expect(disabled.title).toBe("当前筛选结果已全部加载，可直接导出");
      const disabledJson = container.querySelector<HTMLButtonElement>(".logs-export-all-json")!;
      expect(disabledJson.disabled).toBe(true);
      expect(disabledJson.title).toBe("当前筛选结果已全部加载，可直接导出");
    } finally {
      await act(async () => root.unmount());
    }
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "logs unavailable" }, { status: 503 })));
    const failing = document.createElement("div");
    document.body.append(failing);
    const failingRoot = createRoot(failing);
    try {
      await act(async () => {
        failingRoot.render(<LogsPage {...logsProps([log("row-1")], { hasMoreLogs: true, totalLogCount: 2 })} />);
      });
      await act(async () => { failing.querySelector<HTMLButtonElement>(".logs-export-all-csv")!.click(); });
      const alert = failing.querySelector(".logs-export-notice.is-error span");
      expect(alert?.getAttribute("role")).toBe("alert");
      expect(alert?.textContent).toBe("导出全部失败：logs unavailable");
    } finally {
      await act(async () => failingRoot.unmount());
    }
  });
});
