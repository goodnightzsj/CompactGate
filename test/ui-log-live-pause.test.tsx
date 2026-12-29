// @vitest-environment jsdom
import { act, type Dispatch, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HealthResponse, PublicConfig, RequestLogEntry, RequestLogPage } from "../src/shared/types.js";
import { useLogFeed } from "../src/ui/hooks/useLogFeed.js";
import { LogLivePauseButton, LogLivePausedNotice, useLogLivePauseShortcut } from "../src/ui/logs/LogLivePauseButton.js";
import { emptyLogPage } from "../src/ui/logs/log-utils.js";

const noop = () => undefined;
class TestEventSource extends EventTarget {
  static current: TestEventSource | null = null;
  constructor() {
    super();
    TestEventSource.current = this;
  }
  close() {}
  emit(type: string, payload: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }));
  }
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", TestEventSource);
  window.history.replaceState(null, "", "/#logs");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  TestEventSource.current = null;
});

it("pauses live inserts and snapshot log merges, counts new requests and reloads on resume", async () => {
  const responses = [page(["a", "b"]), page(["e", "f"])];
  let fetchCount = 0;
  vi.stubGlobal("fetch", vi.fn(async () => {
    const next = responses[Math.min(fetchCount, responses.length - 1)];
    fetchCount += 1;
    return Response.json(next);
  }));
  const applyRemoteConfig = vi.fn<(config: PublicConfig) => void>();
  const setHealth = vi.fn<Dispatch<SetStateAction<HealthResponse | null>>>();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <Harness applyRemoteConfig={applyRemoteConfig} setHealth={setHealth} />
    ));
    await settle();
    expect(ids(container)).toBe("a,b");
    expect(fetchCount).toBe(1);
    const source = TestEventSource.current!;

    await act(async () => source.emit("log", { operation: "insert", entry: log("c") }));
    expect(ids(container)).toBe("c,a");
    expect(fetchCount).toBe(1);

    const toggle = container.querySelector<HTMLButtonElement>(".logs-live-toggle")!;
    expect(toggle.textContent).toBe("暂停实时");
    expect(toggle.getAttribute("aria-keyshortcuts")).toBe("P");
    expect(container.querySelector(".logs-live-paused-notice")).toBeNull();
    await act(async () => toggle.click());
    expect(container.querySelector("[data-paused]")?.textContent).toBe("1");
    expect(toggle.textContent).toBe("恢复实时");
    expect(container.querySelector(".logs-live-paused-notice")?.textContent).toContain("实时更新已暂停；当前列表保持不变");

    await act(async () => source.emit("log", { operation: "insert", entry: log("d") }));
    expect(ids(container)).toBe("c,a");
    expect(container.querySelector("[data-count]")?.textContent).toBe("1");
    expect(toggle.textContent).toBe("恢复实时 · 1 条");
    expect(container.querySelector(".logs-live-paused-notice")?.textContent).toContain("期间新增 1 条请求");

    await act(async () => source.emit("snapshot", {
      config: { revision: "r2" },
      health: { time: "paused" },
      log_page: page(["z", "y"]),
      logs_invalidated: true
    }));
    expect(ids(container)).toBe("c,a");
    expect(fetchCount).toBe(1);
    expect(applyRemoteConfig).toHaveBeenCalledTimes(1);
    expect(setHealth).toHaveBeenCalledTimes(1);

    await act(async () => toggle.click());
    await settle();
    expect(container.querySelector("[data-paused]")?.textContent).toBe("0");
    expect(container.querySelector("[data-count]")?.textContent).toBe("0");
    expect(fetchCount).toBe(2);
    expect(ids(container)).toBe("e,f");
    expect(toggle.textContent).toBe("暂停实时");
    expect(container.querySelector(".logs-live-paused-notice")).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-paused]")?.textContent).toBe("1");
    const noticeButton = container.querySelector<HTMLButtonElement>(".logs-live-paused-notice button")!;
    expect(noticeButton.textContent).toBe("恢复并刷新");
    await act(async () => noticeButton.click());
    await settle();
    expect(container.querySelector("[data-paused]")?.textContent).toBe("0");
    expect(fetchCount).toBe(3);
  } finally {
    await act(async () => root.unmount());
  }
});

function Harness({
  applyRemoteConfig,
  setHealth
}: {
  applyRemoteConfig: (config: PublicConfig) => void;
  setHealth: Dispatch<SetStateAction<HealthResponse | null>>;
}) {
  const feed = useLogFeed({
    enabled: true,
    filterLogs: true,
    hasConfig: true,
    logPageLimit: 2,
    applyRemoteConfig,
    onServerRecovered: noop,
    setHealth,
    setCodexStatus: noop
  });
  useLogLivePauseShortcut(feed.toggleLivePaused);
  return (
    <>
      <output data-ids>{feed.logPage.logs.map((entry) => entry.request_id).join(",")}</output>
      <output data-paused>{feed.livePaused ? "1" : "0"}</output>
      <output data-count>{feed.pausedLiveCount}</output>
      <LogLivePauseButton
        livePaused={feed.livePaused}
        pausedLiveCount={feed.pausedLiveCount}
        onToggle={feed.toggleLivePaused}
      />
      <LogLivePausedNotice
        livePaused={feed.livePaused}
        pausedLiveCount={feed.pausedLiveCount}
        onToggle={feed.toggleLivePaused}
      />
    </>
  );
}

function ids(container: HTMLElement) {
  return container.querySelector("[data-ids]")?.textContent;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function log(id: string): RequestLogEntry {
  return {
    request_id: id, sequence: 1, time: "2026-12-30T00:00:00Z", completed_at: "2026-12-30T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "gpt-a",
    target_model: "gpt-a", response_model: "gpt-a", status: 200, duration_ms: 10, first_token_ms: 5,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null
  } as RequestLogEntry;
}

function page(ids: string[]): RequestLogPage {
  return {
    ...emptyLogPage(2),
    logs: ids.map(log),
    total: ids.length,
    all_total: ids.length,
    counts: { all: ids.length, primary: ids.length, compact: 0, claude: 0 },
    status_counts: { all: ids.length, normal: ids.length, error: 0 },
    provider_counts: { all: ids.length, openai: ids.length, claude: 0 }
  };
}
