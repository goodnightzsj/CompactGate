// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useLogFeed } from "../src/ui/hooks/useLogFeed.js";
import {
  logFilterHash,
  logFiltersToQuery,
  readLogFiltersFromHash,
  readOpenLogIdFromHash,
  withOpenLogIdHash,
  writeLogFiltersToHash,
  writeOpenLogIdToHash
} from "../src/ui/logs/log-filter-url.js";
import { ALL_HOSTS_FILTER, emptyLogPage } from "../src/ui/logs/log-utils.js";

// Stable identities: the feed's stream effect re-runs when its callbacks change.
const noop = () => undefined;
const feedStubs = {
  applyRemoteConfig: noop,
  onServerRecovered: noop,
  setHealth: noop,
  setCodexStatus: noop
};

afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const DRILLDOWN = {
  from: "2026-12-01T00:00:00.000Z",
  to: "2026-12-02T00:00:00.000Z",
  calendar_tz: "Asia/Shanghai",
  model: "gpt-5-codex"
};

it("reads defaults from an empty or unrelated hash", () => {
  expect(readLogFiltersFromHash("")).toEqual({
    route: "all", status: "all", host: ALL_HOSTS_FILTER, search: ""
  });
  expect(readLogFiltersFromHash("#logs")).toEqual({
    route: "all", status: "all", host: ALL_HOSTS_FILTER, search: ""
  });
  expect(readLogFiltersFromHash("#logs?route=bogus&status=weird&host=__all_hosts__")).toEqual({
    route: "all", status: "all", host: ALL_HOSTS_FILTER, search: ""
  });
  expect(readLogFiltersFromHash("#logs?from=2026-12-01T00:00:00.000Z")).toEqual({
    route: "all", status: "all", host: ALL_HOSTS_FILTER, search: ""
  });
});

it("round-trips filters and drilldown through the hash query", () => {
  const filters = {
    route: "claude" as const,
    status: "error" as const,
    host: "api.example.test",
    search: "timeout 504",
    drilldown: DRILLDOWN
  };
  const query = logFiltersToQuery(filters);
  const hash = logFilterHash(filters, "#logs");
  expect(hash).toBe(`#logs?${query}`);
  expect(readLogFiltersFromHash(hash!)).toEqual(filters);

  const unobserved = { ...filters, drilldown: { ...DRILLDOWN, model: null } };
  expect(readLogFiltersFromHash(logFilterHash(unobserved, "#samples")!)).toEqual(unobserved);

  const noModel = { ...filters, drilldown: { from: DRILLDOWN.from, to: DRILLDOWN.to } };
  expect(readLogFiltersFromHash(logFilterHash(noModel, "#logs")!)).toEqual(noModel);
  expect(logFiltersToQuery({ route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "" })).toBe("");
});

it("round-trips the search recovery filter and ignores unknown values", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  for (const searchRecovery of ["any", "success", "failed", "unsupported", "remembered", "wire_format", "native_error", "always"] as const) {
    const filters = { ...base, searchRecovery };
    expect(readLogFiltersFromHash(logFilterHash(filters, "#logs")!)).toEqual(filters);
    expect(logFiltersToQuery(filters)).toBe(`search_recovery=${searchRecovery}`);
  }
  expect(readLogFiltersFromHash("#logs?search_recovery=unknown")).toEqual(base);
  expect(readLogFiltersFromHash("#logs?search_recovery=")).toEqual(base);
});

it("round-trips an exact response model filter, including the unknown group", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const exact = { ...base, responseModel: "gpt-5-codex" };
  expect(readLogFiltersFromHash(logFilterHash(exact, "#logs")!)).toEqual(exact);
  const unknown = { ...base, responseModel: null };
  const unknownHash = logFilterHash(unknown, "#logs")!;
  expect(unknownHash).toBe("#logs?response_model=");
  expect(readLogFiltersFromHash(unknownHash)).toEqual(unknown);
  expect(readLogFiltersFromHash("#logs?response_model=gpt-a&q=x")).toMatchObject({ responseModel: "gpt-a", search: "x" });
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("responseModel");
});

it("round-trips an exact upstream credential filter, including the unlabeled group", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const exact = { ...base, keyName: "primary-a" };
  expect(readLogFiltersFromHash(logFilterHash(exact, "#logs")!)).toEqual(exact);
  const unlabeled = { ...base, keyName: null };
  const unlabeledHash = logFilterHash(unlabeled, "#logs")!;
  expect(unlabeledHash).toBe("#logs?key_name=");
  expect(readLogFiltersFromHash(unlabeledHash)).toEqual(unlabeled);
  expect(readLogFiltersFromHash("#logs?key_name=primary-a&q=x")).toMatchObject({ keyName: "primary-a", search: "x" });
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("keyName");
});

it("round-trips a minimum duration filter and ignores invalid thresholds", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const slow = { ...base, minDurationMs: 5000 };
  const hash = logFilterHash(slow, "#logs")!;
  expect(hash).toBe("#logs?min_duration_ms=5000");
  expect(readLogFiltersFromHash(hash)).toEqual(slow);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("minDurationMs");
  for (const invalid of ["0", "abc", "-5", "1.5"]) {
    expect(readLogFiltersFromHash(`#logs?min_duration_ms=${invalid}`)).not.toHaveProperty("minDurationMs");
  }
});

it("round-trips a maximum duration filter and a bounded duration range", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const fast = { ...base, maxDurationMs: 300 };
  const hash = logFilterHash(fast, "#logs")!;
  expect(hash).toBe("#logs?max_duration_ms=300");
  expect(readLogFiltersFromHash(hash)).toEqual(fast);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("maxDurationMs");
  for (const invalid of ["0", "abc", "-5", "1.5"]) {
    expect(readLogFiltersFromHash(`#logs?max_duration_ms=${invalid}`)).not.toHaveProperty("maxDurationMs");
  }
  const range = { ...base, minDurationMs: 100, maxDurationMs: 300 };
  const rangeHash = logFilterHash(range, "#logs")!;
  expect(rangeHash).toBe("#logs?min_duration_ms=100&max_duration_ms=300");
  expect(readLogFiltersFromHash(rangeHash)).toEqual(range);
});

it("round-trips first-token latency filters and ignores invalid thresholds", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const slowStart = { ...base, minFirstTokenMs: 3000 };
  const hash = logFilterHash(slowStart, "#logs")!;
  expect(hash).toBe("#logs?min_first_token_ms=3000");
  expect(readLogFiltersFromHash(hash)).toEqual(slowStart);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("minFirstTokenMs");
  const fastStart = { ...base, maxFirstTokenMs: 500 };
  const fastHash = logFilterHash(fastStart, "#logs")!;
  expect(fastHash).toBe("#logs?max_first_token_ms=500");
  expect(readLogFiltersFromHash(fastHash)).toEqual(fastStart);
  const range = { ...base, minFirstTokenMs: 500, maxFirstTokenMs: 3000 };
  const rangeHash = logFilterHash(range, "#logs")!;
  expect(rangeHash).toBe("#logs?min_first_token_ms=500&max_first_token_ms=3000");
  expect(readLogFiltersFromHash(rangeHash)).toEqual(range);
  for (const invalid of ["0", "abc", "-5", "1.5"]) {
    expect(readLogFiltersFromHash(`#logs?min_first_token_ms=${invalid}`)).not.toHaveProperty("minFirstTokenMs");
    expect(readLogFiltersFromHash(`#logs?max_first_token_ms=${invalid}`)).not.toHaveProperty("maxFirstTokenMs");
  }
});

it("round-trips post-first-token latency filters and ignores invalid thresholds", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const slowTail = { ...base, minPostFirstTokenMs: 3000 };
  const hash = logFilterHash(slowTail, "#logs")!;
  expect(hash).toBe("#logs?min_post_first_token_ms=3000");
  expect(readLogFiltersFromHash(hash)).toEqual(slowTail);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("minPostFirstTokenMs");
  const fastTail = { ...base, maxPostFirstTokenMs: 500 };
  const fastHash = logFilterHash(fastTail, "#logs")!;
  expect(fastHash).toBe("#logs?max_post_first_token_ms=500");
  expect(readLogFiltersFromHash(fastHash)).toEqual(fastTail);
  const range = { ...base, minPostFirstTokenMs: 500, maxPostFirstTokenMs: 3000 };
  const rangeHash = logFilterHash(range, "#logs")!;
  expect(rangeHash).toBe("#logs?min_post_first_token_ms=500&max_post_first_token_ms=3000");
  expect(readLogFiltersFromHash(rangeHash)).toEqual(range);
  for (const invalid of ["0", "abc", "-5", "1.5"]) {
    expect(readLogFiltersFromHash(`#logs?min_post_first_token_ms=${invalid}`)).not.toHaveProperty("minPostFirstTokenMs");
    expect(readLogFiltersFromHash(`#logs?max_post_first_token_ms=${invalid}`)).not.toHaveProperty("maxPostFirstTokenMs");
  }
});

it("round-trips generation speed filters and ignores invalid thresholds", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const slow = { ...base, minGenerationTps: 60 };
  const hash = logFilterHash(slow, "#logs")!;
  expect(hash).toBe("#logs?min_generation_tps=60");
  expect(readLogFiltersFromHash(hash)).toEqual(slow);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("minGenerationTps");
  const fast = { ...base, maxGenerationTps: 30 };
  const fastHash = logFilterHash(fast, "#logs")!;
  expect(fastHash).toBe("#logs?max_generation_tps=30");
  expect(readLogFiltersFromHash(fastHash)).toEqual(fast);
  const range = { ...base, minGenerationTps: 10, maxGenerationTps: 120 };
  const rangeHash = logFilterHash(range, "#logs")!;
  expect(rangeHash).toBe("#logs?min_generation_tps=10&max_generation_tps=120");
  expect(readLogFiltersFromHash(rangeHash)).toEqual(range);
  for (const invalid of ["0", "abc", "-5", "1.5"]) {
    expect(readLogFiltersFromHash(`#logs?min_generation_tps=${invalid}`)).not.toHaveProperty("minGenerationTps");
    expect(readLogFiltersFromHash(`#logs?max_generation_tps=${invalid}`)).not.toHaveProperty("maxGenerationTps");
  }
});

it("round-trips an outcome filter and ignores unknown values", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const timedOut = { ...base, outcome: "timeout" as const };
  const hash = logFilterHash(timedOut, "#logs")!;
  expect(hash).toBe("#logs?outcome=timeout");
  expect(readLogFiltersFromHash(hash)).toEqual(timedOut);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("outcome");
  const unrecorded = { ...base, outcome: null };
  const unrecordedHash = logFilterHash(unrecorded, "#logs")!;
  expect(unrecordedHash).toBe("#logs?outcome=");
  expect(readLogFiltersFromHash(unrecordedHash)).toEqual(unrecorded);
  expect(readLogFiltersFromHash("#logs?outcome=exploded")).not.toHaveProperty("outcome");
});

it("round-trips endpoint and status code filters and ignores invalid values", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const exact = { ...base, endpoint: "/v1/responses", statusCode: 502 };
  const hash = logFilterHash(exact, "#logs")!;
  expect(hash).toBe("#logs?endpoint=%2Fv1%2Fresponses&status_code=502");
  expect(readLogFiltersFromHash(hash)).toEqual(exact);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("endpoint");
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("statusCode");
  expect(readLogFiltersFromHash("#logs?endpoint=&status_code=99")).toEqual(base);
  expect(readLogFiltersFromHash("#logs?status_code=abc")).toEqual(base);
  expect(readLogFiltersFromHash("#logs?status_code=600")).toEqual(base);
  expect(readLogFiltersFromHash("#logs?status_code=5.5")).toEqual(base);
});

it("round-trips an error summary filter and ignores blank values", () => {
  const base = { route: "all" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  const failed = { ...base, errorSummary: "upstream failed" };
  const hash = logFilterHash(failed, "#logs")!;
  expect(hash).toBe("#logs?error_summary=upstream+failed");
  expect(readLogFiltersFromHash(hash)).toEqual(failed);
  expect(readLogFiltersFromHash("#logs")).not.toHaveProperty("errorSummary");
  expect(readLogFiltersFromHash("#logs?error_summary=")).toEqual(base);
  expect(readLogFiltersFromHash("#logs?error_summary=%20%20")).toEqual(base);
  expect(readLogFiltersFromHash("#logs?error_summary=%20upstream+failed%20")).toEqual(failed);
});

it("only encodes filters on the log-backed pages", () => {
  const filters = { route: "primary" as const, status: "all" as const, host: ALL_HOSTS_FILTER, search: "" };
  expect(logFilterHash(filters, "#logs")).toBe("#logs?route=primary");
  expect(logFilterHash(filters, "#samples?route=claude")).toBe("#samples?route=primary");
  expect(logFilterHash(filters, "#analytics")).toBeNull();
  expect(logFilterHash(filters, "")).toBeNull();
  expect(logFilterHash({ route: "all", status: "all", host: ALL_HOSTS_FILTER, search: "" }, "#logs?route=claude"))
    .toBe("#logs");
});

it("replaces the current history entry instead of pushing a new one", () => {
  window.history.replaceState({ marker: 1 }, "", "/#logs");
  const lengthBefore = window.history.length;
  writeLogFiltersToHash({ route: "compact", status: "normal", host: "upstream.test", search: "abc" });
  expect(window.location.hash).toBe("#logs?route=compact&status=normal&host=upstream.test&q=abc");
  expect(window.history.length).toBe(lengthBefore);
  expect(window.history.state).toEqual({ marker: 1 });

  window.history.replaceState(null, "", "/#analytics");
  writeLogFiltersToHash({ route: "claude", status: "all", host: ALL_HOSTS_FILTER, search: "" });
  expect(window.location.hash).toBe("#analytics");
});

it("carries the expanded request id in open= without disturbing filters", () => {
  expect(readOpenLogIdFromHash("#logs?open=req-1")).toBe("req-1");
  expect(readOpenLogIdFromHash("#logs?route=claude")).toBeNull();
  expect(readOpenLogIdFromHash("#logs")).toBeNull();
  expect(withOpenLogIdHash("#logs?route=claude&q=x", "req-1")).toBe("#logs?route=claude&q=x&open=req-1");
  expect(withOpenLogIdHash("#logs?route=claude&open=req-1", "req-2")).toBe("#logs?route=claude&open=req-2");
  expect(withOpenLogIdHash("#logs?route=claude&open=req-1", null)).toBe("#logs?route=claude");
  expect(withOpenLogIdHash("#logs?open=req-1", null)).toBe("#logs");
  expect(withOpenLogIdHash("#analytics", "req-1")).toBeNull();
  // Filter edits keep the inspector open.
  expect(logFilterHash(
    { route: "claude", status: "all", host: ALL_HOSTS_FILTER, search: "" },
    "#logs?open=req-1"
  )).toBe("#logs?route=claude&open=req-1");

  window.history.replaceState({ marker: 2 }, "", "/#logs?route=claude");
  writeOpenLogIdToHash("req-9");
  expect(window.location.hash).toBe("#logs?route=claude&open=req-9");
  expect(window.history.state).toEqual({ marker: 2 });
  writeOpenLogIdToHash(null);
  expect(window.location.hash).toBe("#logs?route=claude");
  window.history.replaceState(null, "", "/#analytics");
  writeOpenLogIdToHash("req-9");
  expect(window.location.hash).toBe("#analytics");
});

it("restores filters from the hash on mount and mirrors changes back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/#logs?route=claude&status=error&host=api.example.test&q=timeout" +
    "&from=2026-12-01T00:00:00.000Z&to=2026-12-02T00:00:00.000Z&tz=Asia%2FShanghai&model=gpt-5-codex");
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
    JSON.stringify(emptyLogPage(50)),
    { status: 200, headers: { "content-type": "application/json" } }
  ));
  vi.stubGlobal("fetch", fetchMock);
  let latest: ReturnType<typeof useLogFeed> | null = null;
  function Harness() {
    const feed = useLogFeed({
      enabled: true,
      logView: "logs",
      hasConfig: true,
      logPageLimit: 50,
      ...feedStubs
    });
    latest = feed;
    return <div>{feed.hostFilter}</div>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(latest!.routeFilter).toBe("claude");
    expect(latest!.statusFilter).toBe("error");
    expect(latest!.hostFilter).toBe("api.example.test");
    expect(latest!.searchFilter).toBe("timeout");
    expect(latest!.drilldown).toEqual({
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-02T00:00:00.000Z",
      calendar_tz: "Asia/Shanghai",
      model: "gpt-5-codex"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("/api/logs/recent?");
    const params = new URL(url, "http://localhost").searchParams;
    expect(params.get("route")).toBe("claude");
    expect(params.get("status")).toBe("error");
    expect(params.get("host")).toBe("api.example.test");
    expect(params.get("search")).toBe("timeout");
    expect(params.get("from")).toBe("2026-12-01T00:00:00.000Z");
    expect(params.get("to")).toBe("2026-12-02T00:00:00.000Z");
    expect(params.get("calendar_tz")).toBe("Asia/Shanghai");
    expect(params.get("model")).toBe("gpt-5-codex");
    expect(window.location.hash).toContain("#logs?route=claude&status=error&host=api.example.test&q=timeout");

    await act(async () => { latest!.setHostFilter("other.example.test"); });
    expect(window.location.hash).toContain("host=other.example.test");
    expect(window.location.hash).toContain("route=claude");

    await act(async () => { latest!.setRouteFilter("all"); latest!.setStatusFilter("all"); latest!.setSearchFilter(""); latest!.setHostFilter(ALL_HOSTS_FILTER); latest!.setDrilldown(undefined); });
    expect(window.location.hash).toBe("#logs");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps filters in the hash when switching between logs and samples", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/#logs?route=claude");
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
    JSON.stringify(emptyLogPage(50)),
    { status: 200, headers: { "content-type": "application/json" } }
  ));
  vi.stubGlobal("fetch", fetchMock);
  let latest: ReturnType<typeof useLogFeed> | null = null;
  function Harness({ logView }: { logView: "logs" | "samples" | null }) {
    const feed = useLogFeed({
      enabled: true,
      logView,
      hasConfig: true,
      logPageLimit: 50,
      ...feedStubs
    });
    latest = feed;
    return <div>{feed.hostFilter}</div>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<Harness logView="logs" />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { latest!.setSearchFilter("timeout"); });
    expect(window.location.hash).toBe("#logs?route=claude&q=timeout");

    // Navigation replaces the hash with the bare page path before the effect runs.
    window.history.replaceState(null, "", "/#samples");
    await act(async () => { root.render(<Harness logView="samples" />); });
    expect(window.location.hash).toBe("#samples?route=claude&q=timeout");

    window.history.replaceState(null, "", "/#logs");
    await act(async () => { root.render(<Harness logView="logs" />); });
    expect(window.location.hash).toBe("#logs?route=claude&q=timeout");

    window.history.replaceState(null, "", "/#analytics");
    await act(async () => { root.render(<Harness logView={null} />); });
    expect(window.location.hash).toBe("#analytics");
  } finally {
    await act(async () => root.unmount());
  }
});
