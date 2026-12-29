// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { LogsPage } from "../src/ui/logs/LogsPage.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";
import type { RequestLogEntry } from "../src/shared/types.js";

vi.mock("../src/ui/logs/useNarrowViewport.js", () => ({ useNarrowViewport: () => false, useMediaQuery: () => true }));
const noop = () => undefined;
class Observer { observe() {} unobserve() {} disconnect() {} }
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

function log(id: string, index: number): RequestLogEntry {
  return {
    request_id: id, sequence: 10 - index, time: `2026-12-27T00:00:0${index}Z`, completed_at: `2026-12-27T00:00:0${index + 1}Z`,
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "stream",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "synthetic",
    target_model: "synthetic", response_model: "synthetic", status: 200, duration_ms: 10, first_token_ms: 5,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "synthetic.invalid", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null
  } as RequestLogEntry;
}

it("walks rows with J/K, expands with Enter, collapses with Escape and focuses search with /", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("scrollTo", noop);
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const logs = [log("row-1", 0), log("row-2", 1), log("row-3", 2)];
  const onToggleLivePaused = vi.fn();
  const props: ComponentProps<typeof LogsPage> = {
    logs, logCounts: { all: 3, primary: 3, compact: 0, claude: 0 }, providerCounts: { all: 3, openai: 3, claude: 0 },
    statusCounts: { all: 3, normal: 3, error: 0 }, totalLogCount: 3, allLogCount: 3, hostOptions: [],
    hasMoreLogs: false, isLoadingLogs: false, isLoadingMoreLogs: false, hasStaleLogs: false,
    routeFilter: "all", statusFilter: "all", hostFilter: ALL_HOSTS_FILTER, searchFilter: "", error: null,
    onDrilldownChange: noop, onRouteFilterChange: noop, onStatusFilterChange: noop, onHostFilterChange: noop,
    onSearchFilterChange: noop, onLoadMore: noop, onRetryLogs: noop, onOpenSamples: noop,
    onToggleLivePaused
  };
  const press = async (key: string, target: EventTarget = window) => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  };
  try {
    await act(async () => root.render(<LogsPage {...props} />));
    const rows = [...container.querySelectorAll<HTMLElement>("tr.log-row")];
    expect(rows).toHaveLength(3);

    await press("j");
    expect(document.activeElement).toBe(rows[0]);
    await press("j");
    expect(document.activeElement).toBe(rows[1]);
    await press("k");
    expect(document.activeElement).toBe(rows[0]);
    await press("k");
    expect(document.activeElement).toBe(rows[0]);

    await press("Enter", rows[0]);
    expect(rows[0].getAttribute("aria-expanded")).toBe("true");
    await press("Escape");
    expect(rows[0].getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(rows[0]);

    await press("/");
    const search = container.querySelector<HTMLInputElement>(".logs-search-input")!;
    expect(document.activeElement).toBe(search);
    await press("j", search);
    expect(document.activeElement).toBe(search);

    await press("p");
    expect(onToggleLivePaused).toHaveBeenCalledTimes(1);
    await press("p", search);
    expect(onToggleLivePaused).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
