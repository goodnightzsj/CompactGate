import { expect, it, vi } from "vitest";
import type { LiveRequestSnapshotEntry } from "../src/shared/types.js";
import { LiveRequestTracker } from "../src/server/live-requests.js";
import { captureBody, openSseStream, startApp, startUpstream } from "./helpers/server-test-utils.js";

it("tracks begin, annotate, elapsed and end", () => {
  const tracker = new LiveRequestTracker();
  tracker.begin({ request_id: "r1", method: "POST", path: "/v1/responses", started_at: "2026-12-27T00:00:00.000Z" });
  expect(tracker.size).toBe(1);
  expect(tracker.snapshot(Date.parse("2026-12-27T00:00:01.500Z"))).toEqual([{
    request_id: "r1",
    method: "POST",
    path: "/v1/responses",
    started_at: "2026-12-27T00:00:00.000Z",
    route: null,
    profile_id: null,
    upstream_host: null,
    phase: "reading",
    attempt: 0,
    elapsed_ms: 1500
  }]);

  tracker.annotate("r1", { route: "compact", profile_id: "codex-main", upstream_host: "upstream.invalid", phase: "preparing" });
  expect(tracker.snapshot(0)[0]).toMatchObject({
    route: "compact",
    profile_id: "codex-main",
    upstream_host: "upstream.invalid",
    phase: "preparing",
    attempt: 0,
    elapsed_ms: 0
  });
  tracker.annotate("r1", { phase: "upstream", attempt: 2 });
  expect(tracker.snapshot(0)[0]).toMatchObject({ phase: "upstream", attempt: 2 });

  tracker.annotate("missing", { route: "claude" });
  tracker.end("missing");
  tracker.end("r1");
  expect(tracker.size).toBe(0);
  expect(tracker.snapshot()).toEqual([]);
});

it("dispatches change events only when the snapshot changes", () => {
  const tracker = new LiveRequestTracker();
  let changes = 0;
  tracker.addEventListener("change", () => { changes += 1; });
  tracker.begin({ request_id: "r1", method: "POST", path: "/v1/responses", started_at: "2026-12-27T00:00:00.000Z" });
  expect(changes).toBe(1);
  tracker.begin({ request_id: "r1", method: "POST", path: "/v1/responses", started_at: "2026-12-27T00:00:00.000Z" });
  expect(changes).toBe(1);
  tracker.annotate("missing", { route: "primary" });
  expect(changes).toBe(1);
  tracker.annotate("r1", { phase: "reading" });
  expect(changes).toBe(1);
  tracker.annotate("r1", { route: "primary", phase: "preparing" });
  expect(changes).toBe(2);
  tracker.annotate("r1", { route: "primary", phase: "preparing" });
  expect(changes).toBe(2);
  tracker.end("missing");
  expect(changes).toBe(2);
  tracker.end("r1");
  expect(changes).toBe(3);
  tracker.end("r1");
  expect(changes).toBe(3);
});

it("bounds the registry and evicts the oldest in-flight entry", () => {
  const tracker = new LiveRequestTracker(2);
  tracker.begin({ request_id: "a", method: "POST", path: "/v1/a", started_at: "2026-12-27T00:00:00.000Z" });
  tracker.begin({ request_id: "b", method: "POST", path: "/v1/b", started_at: "2026-12-27T00:00:01.000Z" });
  tracker.begin({ request_id: "c", method: "POST", path: "/v1/c", started_at: "2026-12-27T00:00:02.000Z" });
  tracker.begin({ request_id: "c", method: "POST", path: "/v1/c", started_at: "2026-12-27T00:00:02.000Z" });
  expect(tracker.size).toBe(2);
  expect(tracker.snapshot().map((entry) => entry.request_id)).toEqual(["b", "c"]);
});

it("serves in-flight proxy requests from /api/live and clears them on completion", async () => {
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const primary = await startUpstream(async (req, res) => {
    await captureBody(req);
    await gate;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "resp_live",
      object: "response",
      status: "completed",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    }));
  });
  const app = await startApp(primary.url, primary.url);

  expect(await (await fetch(`${app.url}/api/live`)).json()).toEqual({ requests: [] });

  const pending = fetch(`${app.url}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-test", input: "live view" })
  });
  await vi.waitFor(async () => {
    const live = await (await fetch(`${app.url}/api/live`)).json();
    expect(live.requests).toHaveLength(1);
    expect(live.requests[0]).toMatchObject({
      method: "POST",
      path: "/v1/responses",
      route: "primary",
      upstream_host: new URL(primary.url).host,
      phase: "upstream",
      attempt: 1
    });
    expect(live.requests[0].request_id).toEqual(expect.any(String));
    expect(live.requests[0].elapsed_ms).toBeGreaterThanOrEqual(0);
  }, { timeout: 3000, interval: 20 });

  release!();
  const response = await pending;
  expect(response.status).toBe(200);
  await response.text();
  await vi.waitFor(async () => {
    expect(await (await fetch(`${app.url}/api/live`)).json()).toEqual({ requests: [] });
  }, { timeout: 3000, interval: 20 });
});

it("pushes live updates on /api/events as requests enter, change phase and finish", async () => {
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const primary = await startUpstream(async (req, res) => {
    await captureBody(req);
    await gate;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "resp_live",
      object: "response",
      status: "completed",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    }));
  });
  const app = await startApp(primary.url, primary.url);
  const stream = await openSseStream(`${app.url}/api/events`);
  await stream.waitForEvent("snapshot");
  expect(await stream.waitForEvent("live")).toEqual({ requests: [] });

  const pending = fetch(`${app.url}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-test", input: "live push" })
  });
  const inFlight = await waitForLive(stream, (requests) =>
    requests.some((entry) => entry.phase === "upstream" && entry.attempt === 1));
  expect(inFlight).toHaveLength(1);
  expect(inFlight[0]).toMatchObject({
    method: "POST",
    path: "/v1/responses",
    route: "primary",
    upstream_host: new URL(primary.url).host,
    phase: "upstream",
    attempt: 1
  });
  expect(inFlight[0].request_id).toEqual(expect.any(String));

  release!();
  const response = await pending;
  expect(response.status).toBe(200);
  await response.text();
  await waitForLive(stream, (requests) => requests.length === 0);
  await stream.close();
});

async function waitForLive(
  stream: Awaited<ReturnType<typeof openSseStream>>,
  predicate: (requests: LiveRequestSnapshotEntry[]) => boolean
): Promise<LiveRequestSnapshotEntry[]> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Timed out waiting for live event.");
    const payload = await stream.waitForEvent("live", remaining) as { requests: LiveRequestSnapshotEntry[] };
    if (predicate(payload.requests)) return payload.requests;
  }
}
