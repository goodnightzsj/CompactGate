// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RequestLogEntry, RequestLogPage, RouteKind } from "../src/shared/types.js";
import { useLogFeed } from "../src/ui/hooks/useLogFeed.js";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { emptyLogPage } from "../src/ui/logs/log-utils.js";

const roots = new Set<Root>();
const noop = () => undefined;
class SyntheticEventSource extends EventTarget { close() {} }

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", SyntheticEventSource);
  vi.stubGlobal("IntersectionObserver", class {
    observe() {} unobserve() {} disconnect() {}
  });
  vi.stubGlobal("scrollTo", noop);
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), {
    matches: media === "(prefers-reduced-motion: reduce)", media,
    addListener: noop, removeListener: noop
  }));
});
afterEach(async () => {
  await act(async () => { for (const root of roots) root.unmount(); });
  roots.clear();
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Harness() {
  const feed = useLogFeed({ enabled: true, filterLogs: true, hasConfig: true, logPageLimit: 2,
    applyRemoteConfig: noop, onServerRecovered: noop, setHealth: noop, setCodexStatus: noop });
  const page = feed.logPage;
  return <>
    <output>{JSON.stringify({ ids: page.logs.map(log => log.request_id), stale: feed.hasStaleLogs })}</output>
    <button onClick={() => feed.setRouteFilter("compact")}>select compact</button>
    <LogsPage logs={page.logs} logCounts={page.counts} providerCounts={page.provider_counts}
      statusCounts={page.status_counts} totalLogCount={page.total} allLogCount={page.all_total}
      hostOptions={feed.hostOptions} hasMoreLogs={page.has_more} isLoadingLogs={feed.isLoadingLogs}
      isLoadingMoreLogs={feed.isLoadingMoreLogs} hasStaleLogs={feed.hasStaleLogs}
      routeFilter={feed.routeFilter} statusFilter={feed.statusFilter} hostFilter={feed.hostFilter}
      searchFilter={feed.searchFilter} onDrilldownChange={feed.setDrilldown}
      onRouteFilterChange={feed.setRouteFilter} onStatusFilterChange={feed.setStatusFilter}
      onHostFilterChange={feed.setHostFilter} onSearchFilterChange={feed.setSearchFilter}
      onLoadMore={feed.loadMoreLogs} onRetryLogs={feed.retryLogs} onOpenSamples={noop} error={feed.logError} />
  </>;
}

function log(id: string, route: RouteKind): RequestLogEntry {
  return {
    time: "2026-11-29T00:00:00.000Z", completed_at: "2026-11-29T00:00:01.000Z", route,
    method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "stream",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "synthetic",
    target_model: "synthetic", response_model: "synthetic", status: 200, duration_ms: 1, first_token_ms: null,
    input_tokens: null, output_tokens: null, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: null,
    upstream_host: "synthetic.invalid", user_agent: null, key_name: null, request_id: id, error_summary: null,
    capture_path: null, capture_status: "none"
  };
}
function page(route: RouteKind, offset: number): RequestLogPage {
  return { ...emptyLogPage(2), offset, logs: [log(`${route}-${4 - offset}`, route), log(`${route}-${3 - offset}`, route)],
    total: 4, all_total: 8, has_more: offset === 0,
    counts: { all: 8, primary: 4, compact: 4, claude: 0 },
    status_counts: { all: 8, normal: 8, error: 0 }, provider_counts: { all: 8, openai: 8, claude: 0 },
    host_counts: [{ host: "synthetic.invalid", total: 8, primary: 4, compact: 4, claude: 0 }] };
}

async function click(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find(item => item.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}
async function nearBottom(container: HTMLElement) {
  const body = container.querySelector<HTMLDivElement>(".log-table-body")!;
  Object.defineProperties(body, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 500 }
  });
  body.scrollTop = 490;
  await act(async () => body.dispatchEvent(new Event("scroll", { bubbles: true })));
}
function state(container: HTMLElement) { return JSON.parse(container.querySelector("output")!.textContent!); }

it.each([
  { scrollDuringError: false, useButton: false },
  { scrollDuringError: true, useButton: false },
  { scrollDuringError: true, useButton: true }
])("can load older results after filter retry: %j", async ({ scrollDuringError, useButton }) => {
  let recovered = false;
  let moreReads = 0;
  let finishMore!: () => void;
  const moreResponseReady = new Promise<void>((resolve) => { finishMore = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input, "http://synthetic.invalid");
    expect(url.pathname).toBe("/api/logs/recent");
    const route = url.searchParams.get("route") === "compact" ? "compact" : "primary";
    const offset = Number(url.searchParams.get("offset"));
    if (route === "compact" && !recovered) return Response.json({ error: "Synthetic filtered read failure" }, { status: 503 });
    if (offset > 0) {
      moreReads++;
      await moreResponseReady;
    }
    return Response.json(page(route, offset));
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.add(root);
  await act(async () => root.render(<StrictMode><Harness /></StrictMode>));
  expect(state(container)).toEqual({ ids: ["primary-4", "primary-3"], stale: false });
  await click(container, "select compact");
  expect(state(container)).toEqual({ ids: ["primary-4", "primary-3"], stale: true });
  if (scrollDuringError) await nearBottom(container);
  expect(moreReads).toBe(0);
  recovered = true;
  await click(container, "重试日志");
  expect(state(container)).toEqual({ ids: ["compact-4", "compact-3"], stale: false });
  if (useButton) await click(container, "加载更早日志 (2/4)");
  else await nearBottom(container);
  expect(moreReads).toBe(1);
  await nearBottom(container);
  await nearBottom(container);
  expect(moreReads).toBe(1);
  expect(state(container)).toEqual({ ids: ["compact-4", "compact-3"], stale: false });
  await act(async () => finishMore());
  expect({ moreReads, state: state(container) }).toEqual({ moreReads: 1,
    state: { ids: ["compact-4", "compact-3", "compact-2", "compact-1"], stale: false } });
});
