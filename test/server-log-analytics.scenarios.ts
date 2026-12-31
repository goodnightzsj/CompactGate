import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { LogStatsSnapshot, RequestLogPage } from "../src/shared/types.js";
import { fetchMoreLogPage, fetchPendingLogPage } from "../src/ui/hooks/useLogFeed.js";
import { RequestLogger } from "../src/server/logger.js";
import { LogStatsBusyError } from "../src/server/log-stats-reader.js";
import {
  startApp,
  startUpstream
} from "./helpers/server-test-utils.js";

describe("log stats API", () => {
  it("continues polling-mode history at the last persisted sequence despite unseen head inserts", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    const originalFetch = globalThis.fetch;
    const redirect = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      originalFetch(typeof input === "string" && input.startsWith("/") ? app.url + input : input, init));
    try {
      const insert = db.prepare(`INSERT INTO request_logs
        (time, route, method, path, status, duration_ms, upstream_host, request_id)
        VALUES (?, ?, 'POST', '/v1/responses', 200, 1, 'fixture.invalid', ?)`);
      const add = (i: number, route = "primary") => insert.run(
        new Date(Date.UTC(2026, 0, 15 - i)).toISOString(), route, "fixture-" + i);
      for (let i = 1; i <= 6; i++) add(i);
      const pending: Parameters<typeof fetchMoreLogPage>[0] = {
        controller: new AbortController(), generation: 1, snapshot: null, liveEvents: [],
        query: { route: "primary", status: "normal", host: "fixture.invalid", search: "fixture-", limit: 2 }
      };
      const initial = await fetchPendingLogPage(pending, () => true);
      const expanded = await fetchMoreLogPage(pending, initial, () => true);
      const sequences = (page: RequestLogPage) => page.logs.map(row => row.sequence);
      expect(sequences(expanded)).toEqual([6, 5, 4, 3]);
      for (let i = 7; i <= 9; i++) add(i);
      add(10, "compact");
      const older = await fetchMoreLogPage(pending, expanded, () => true);
      expect(sequences(older)).toEqual([6, 5, 4, 3, 2, 1]);
      expect(older).toMatchObject({ has_more: false, total: 9, all_total: 10, latest_sequence: 10,
        counts: { all: 10, primary: 9, compact: 1 }, status_counts: { all: 9, normal: 9 } });
      const legacy = await originalFetch(app.url + "/api/logs/recent?route=primary&limit=2&offset=4");
      const page = await legacy.json() as RequestLogPage;
      expect(sequences(page)).toEqual([5, 4]);
      expect(page).toMatchObject({ offset: 4, total: 9, has_more: true });
      for (const params of ["before_sequence=0", "before_sequence=1.5", "before_sequence=9007199254740992", "before_sequence=3&offset=1"]) {
        const invalid = await originalFetch(app.url + "/api/logs/recent?" + params);
        expect(invalid.status).toBe(400);
        await invalid.arrayBuffer();
      }
    } finally { redirect.mockRestore(); db.close(); }
  });

  it("scopes statistics to one route and rejects unknown route values", async () => {
    const app = await startApp();
    const from = "2026-08-07T00:00:00.000Z";
    const to = "2026-08-08T00:00:00.000Z";
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens)
        VALUES (?, ?, 'POST', '/v1/responses', 200, 10, 'synthetic.invalid', ?, 10)`);
      insert.run(from, "primary", "r-primary-1");
      insert.run(from, "primary", "r-primary-2");
      insert.run(from, "claude", "r-claude-1");
      insert.run(from, "compact", "r-compact-1");
      db.exec("UPDATE request_logs SET claude_scene = 'default' WHERE request_id = 'r-claude-1'");
    } finally { db.close(); }
    const base = `${app.url}/api/logs/stats?${new URLSearchParams({ from, to })}`;
    const all = await (await fetch(base)).json();
    expect(all.summary.requests).toBe(4);
    expect(all.range).toMatchObject({ from, to });
    expect(all.range).not.toHaveProperty("route");
    expect(all.by_scene).toEqual([
      { scene: "default", requests: 1, error_requests: 0, total_tokens: 10, average_duration_ms: 10 }
    ]);
    for (const [route, requests] of [["primary", 2], ["claude", 1], ["compact", 1]] as const) {
      const response = await fetch(`${base}&route=${route}`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.range).toMatchObject({ from, to, route });
      expect(body.summary.requests).toBe(requests);
      expect(body.by_route).toEqual([expect.objectContaining({ route, requests })]);
      expect(body.by_scene).toEqual(route === "claude" ? all.by_scene : []);
      expect(body.trend.reduce((sum: number, row: { requests: number }) => sum + row.requests, 0)).toBe(requests);
    }
    const usage = await fetch(`${base}&view=usage&route=claude`);
    expect(usage.status).toBe(200);
    const usageBody = await usage.json();
    expect(usageBody).toMatchObject({
      view: "usage", range: expect.objectContaining({ from, to, route: "claude" }), summary: { requests: 1 }
    });
    expect(usageBody).not.toHaveProperty("by_scene");
    expect(usageBody).not.toHaveProperty("scene_trend");
    for (const invalid of ["route=unknown", "route=", "route=all"]) {
      const response = await fetch(`${base}&${invalid}`);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: "logs stats route must be primary, compact or claude."
      });
    }
  });

  it("scopes statistics to one Claude scene and rejects unknown scene values", async () => {
    const app = await startApp();
    const from = "2026-08-07T00:00:00.000Z";
    const to = "2026-08-08T00:00:00.000Z";
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, claude_scene)
        VALUES (?, ?, 'POST', ?, 200, 10, 'synthetic.invalid', ?, 10, ?)`);
      insert.run(from, "claude", "/v1/messages", "sf-default-1", "default");
      insert.run(from, "claude", "/v1/messages", "sf-background-1", "background");
      insert.run(from, "claude", "/v1/messages", "sf-background-2", "background");
      insert.run(from, "primary", "/v1/responses", "sf-primary-1", null);
    } finally { db.close(); }
    const base = `${app.url}/api/logs/stats?${new URLSearchParams({ from, to })}`;
    const full = await (await fetch(`${base}&scene=background`)).json();
    expect(full.range).toMatchObject({ from, to, scene: "background" });
    expect(full.summary.requests).toBe(2);
    expect(full.by_scene).toEqual([expect.objectContaining({ scene: "background", requests: 2 })]);
    expect(full.scene_trend).toEqual([
      expect.objectContaining({ bucket_start: "2026-08-07T00:00:00.000Z", scene: "background", requests: 2, error_requests: 0 })
    ]);
    expect((await (await fetch(`${base}&scene=background&route=claude`)).json()).summary.requests).toBe(2);
    expect((await (await fetch(`${base}&scene=background&route=primary`)).json()).summary.requests).toBe(0);
    const usage = await fetch(`${base}&view=usage&scene=background&compare=previous`);
    expect(usage.status).toBe(200);
    const usageBody = await usage.json();
    expect(usageBody).toMatchObject({
      view: "usage", range: expect.objectContaining({ from, to, scene: "background" }), summary: { requests: 2 }
    });
    expect(usageBody).not.toHaveProperty("by_scene");
    expect(usageBody).not.toHaveProperty("scene_trend");
    for (const invalid of ["scene=unknown", "scene="]) {
      const response = await fetch(`${base}&${invalid}`);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: "logs stats scene must be default, long_context, background, web_search, thinking or image."
      });
    }
  });

  it("scopes statistics to normal or error requests and rejects unknown status values", async () => {
    const app = await startApp();
    const from = "2026-08-07T00:00:00.000Z";
    const to = "2026-08-08T00:00:00.000Z";
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, error_summary)
        VALUES (?, ?, 'POST', ?, ?, ?, 'synthetic.invalid', ?, ?, ?)`);
      insert.run(from, "primary", "/v1/responses", 200, 10, "st-normal-1", 5, null);
      insert.run(from, "claude", "/v1/messages", 200, 30, "st-soft-1", 15, "soft failure");
      insert.run(from, "claude", "/v1/messages", 502, 20, "st-error-1", 0, "upstream down");
      insert.run(from, "primary", "/v1/responses", 500, 40, "st-error-2", 3, "boom");
    } finally { db.close(); }
    const base = `${app.url}/api/logs/stats?${new URLSearchParams({ from, to })}`;
    const errors = await (await fetch(`${base}&status=error`)).json();
    expect(errors.range).toMatchObject({ from, to, status: "error" });
    expect(errors.summary).toMatchObject({ requests: 3, normal_requests: 0, error_requests: 3, total_tokens: 18 });
    expect(errors.by_route).toEqual([
      expect.objectContaining({ route: "claude", requests: 2 }),
      expect.objectContaining({ route: "primary", requests: 1 })
    ]);
    expect((errors.slowest_requests as Array<{ request_id: string }>).map((row) => row.request_id))
      .toEqual(["st-error-2", "st-soft-1", "st-error-1"]);
    expect((await (await fetch(`${base}&status=error&route=claude`)).json()).summary.requests).toBe(2);
    const normal = await (await fetch(`${base}&status=normal`)).json();
    expect(normal.range).toMatchObject({ from, to, status: "normal" });
    expect(normal.summary).toMatchObject({ requests: 1, normal_requests: 1, error_requests: 0, total_tokens: 5 });
    const usage = await fetch(`${base}&view=usage&status=error&compare=previous`);
    expect(usage.status).toBe(200);
    expect(await usage.json()).toMatchObject({
      view: "usage", range: expect.objectContaining({ from, to, status: "error" }), summary: { requests: 3, total_tokens: 18 }
    });
    for (const invalid of ["status=all", "status=", "status=ok"]) {
      const response = await fetch(`${base}&${invalid}`);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: "logs stats status must be normal or error when supplied."
      });
    }
  });

  it("scopes statistics to one effective response model and rejects oversized model values", async () => {
    const app = await startApp();
    const from = "2026-08-07T00:00:00.000Z";
    const to = "2026-08-08T00:00:00.000Z";
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, response_model, response_model_source, target_model)
        VALUES (?, ?, 'POST', ?, ?, ?, 'synthetic.invalid', ?, ?, ?, ?, ?)`);
      insert.run(from, "primary", "/v1/responses", 200, 10, "md-api-alpha-1", 5, "alpha", "upstream", null);
      insert.run(from, "primary", "/v1/responses", 200, 20, "md-api-alpha-2", 7, "alpha", "upstream", null);
      insert.run(from, "claude", "/v1/messages", 502, 30, "md-api-beta-1", 0, "beta", "upstream", null);
      insert.run(from, "claude", "/v1/messages", 200, 10, "md-api-beta-2", 0, "beta", "upstream", null);
      insert.run(from, "primary", "/v1/responses", 200, 50, "md-api-unknown-1", 3, null, "upstream", null);
    } finally { db.close(); }
    const base = `${app.url}/api/logs/stats?${new URLSearchParams({ from, to })}`;
    const alpha = await (await fetch(`${base}&model=alpha`)).json();
    expect(alpha.range).toMatchObject({ from, to, model: "alpha" });
    expect(alpha.summary).toMatchObject({ requests: 2, normal_requests: 2, error_requests: 0, total_tokens: 12, average_duration_ms: 15 });
    expect(alpha.by_model.map((row: { model: string | null; requests: number }) => [row.model, row.requests])).toEqual([["alpha", 2]]);
    expect(alpha.model_options).toEqual([
      { model: "alpha", requests: 2 },
      { model: "beta", requests: 2 },
      { model: null, requests: 1 }
    ]);
    expect((await (await fetch(`${base}&model=alpha&route=claude`)).json()).summary.requests).toBe(0);
    const unknown = await (await fetch(`${base}&model=`)).json();
    expect(unknown.range).toMatchObject({ from, to, model: null });
    expect(unknown.summary.requests).toBe(1);
    expect(unknown.model_options).toHaveLength(3);
    const usage = await fetch(`${base}&view=usage&model=beta&compare=previous`);
    expect(usage.status).toBe(200);
    expect(await usage.json()).toMatchObject({
      view: "usage", range: expect.objectContaining({ from, to, model: "beta" }),
      summary: { requests: 2, error_requests: 1 }
    });
    const tooLong = await fetch(`${base}&model=${"x".repeat(8193)}`);
    expect(tooLong.status).toBe(400);
    await expect(tooLong.json()).resolves.toMatchObject({ error: "logs stats model filter is too long." });
  });

  it("scopes statistics to one routing profile and rejects oversized profile values", async () => {
    const app = await startApp();
    const from = "2026-08-07T00:00:00.000Z";
    const to = "2026-08-08T00:00:00.000Z";
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens, profile_id, profile_name)
        VALUES (?, ?, 'POST', ?, 200, 10, 'synthetic.invalid', ?, 10, ?, ?)`);
      insert.run(from, "primary", "/v1/responses", "pf-a-1", "profile-a", "Profile A");
      insert.run(from, "primary", "/v1/responses", "pf-a-2", "profile-a", "Profile A");
      insert.run(from, "claude", "/v1/messages", "pf-b-1", "profile-b", "Profile B");
      insert.run(from, "primary", "/v1/responses", "pf-none-1", null, null);
    } finally { db.close(); }
    const base = `${app.url}/api/logs/stats?${new URLSearchParams({ from, to })}`;
    const profileA = {
      profile_id: "profile-a", profile_name: "Profile A", requests: 2, error_requests: 0,
      usage_observed_requests: 2, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
      cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 20,
      average_duration_ms: 10, average_generation_tps: null
    };
    const unrecordedRow = {
      profile_id: null, profile_name: null, requests: 1, error_requests: 0,
      usage_observed_requests: 1, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
      cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 10,
      average_duration_ms: 10, average_generation_tps: null
    };
    const profileB = {
      profile_id: "profile-b", profile_name: "Profile B", requests: 1, error_requests: 0,
      usage_observed_requests: 1, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
      cache_creation_tokens: 0, reasoning_tokens: 0, total_tokens: 10,
      average_duration_ms: 10, average_generation_tps: null
    };
    const all = await (await fetch(base)).json();
    expect(all.by_profile).toEqual([profileA, unrecordedRow, profileB]);
    const filtered = await (await fetch(`${base}&profile_id=profile-a`)).json();
    expect(filtered.range).toMatchObject({ from, to, profile_id: "profile-a" });
    expect(filtered.summary.requests).toBe(2);
    expect(filtered.by_profile).toEqual([profileA]);
    expect((await (await fetch(`${base}&profile_id=profile-a&route=claude`)).json()).summary.requests).toBe(0);
    const unrecorded = await (await fetch(`${base}&profile_id=`)).json();
    expect(unrecorded.range).toMatchObject({ from, to, profile_id: null });
    expect(unrecorded.summary.requests).toBe(1);
    expect(unrecorded.by_profile).toEqual([unrecordedRow]);
    expect((await (await fetch(`${base}&profile_id=missing`)).json()).summary.requests).toBe(0);
    const usage = await fetch(`${base}&view=usage&profile_id=profile-a&compare=previous`);
    expect(usage.status).toBe(200);
    const usageBody = await usage.json();
    expect(usageBody).toMatchObject({
      view: "usage", range: expect.objectContaining({ from, to, profile_id: "profile-a" }), summary: { requests: 2 }
    });
    expect(usageBody.by_profile).toEqual([profileA]);
    const allUsage = await (await fetch(`${base}&view=usage`)).json();
    expect(allUsage.by_profile).toEqual([profileA, unrecordedRow, profileB]);
    const tooLong = await fetch(`${base}&profile_id=${"x".repeat(8193)}`);
    expect(tooLong.status).toBe(400);
    await expect(tooLong.json()).resolves.toMatchObject({ error: "logs stats profile filter is too long." });
  });

  it("reports search fallback activity in the full stats view only", async () => {
    const app = await startApp();
    const from = "2026-08-07T00:00:00.000Z";
    const to = "2026-08-08T00:00:00.000Z";
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, web_search_recovery)
        VALUES (?, ?, 'POST', '/anthropic/v1/messages', 200, 10, 'synthetic.invalid', ?, ?)`);
      insert.run(from, "claude", "sr-api-1", '{"reason":"unsupported","native_status":400,"providers":["mysearch"],"searches":1,"model_rounds":2,"outcome":"success"}');
      insert.run(from, "claude", "sr-api-2", '{"reason":"native_error","native_status":502,"providers":["tavily"],"searches":2,"model_rounds":3,"outcome":"failed"}');
      insert.run(from, "primary", "sr-api-3", '{"reason":"always","native_status":null,"providers":["tavily"],"searches":1,"model_rounds":2,"outcome":"success"}');
    } finally { db.close(); }
    const base = `${app.url}/api/logs/stats?${new URLSearchParams({ from, to })}`;
    const full = await (await fetch(base)).json();
    expect(full.search_recovery).toMatchObject({
      requests: 3, success_requests: 2, failed_requests: 1, searches: 4,
      providers: [{ provider: "tavily", requests: 2 }, { provider: "mysearch", requests: 1 }]
    });
    const claude = await (await fetch(`${base}&route=claude`)).json();
    expect(claude.search_recovery).toMatchObject({
      requests: 2, success_requests: 1, failed_requests: 1, searches: 3,
      providers: [{ provider: "mysearch", requests: 1 }, { provider: "tavily", requests: 1 }]
    });
    const usage = await (await fetch(`${base}&view=usage`)).json();
    expect(usage).not.toHaveProperty("search_recovery");
  });

  it("uses the selected window's actual duration for per-minute rates", async () => {
    const app = await startApp();
    const from = "2026-08-07T00:00:00.000Z";
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, total_tokens)
        VALUES (?, 'primary', 'POST', '/v1/responses', 200, 1, 'synthetic.invalid', 'one-request', 12)`).run(from);
    } finally { db.close(); }
    for (const view of ["", "&view=usage"]) {
      for (const [seconds, rpm, tpm] of [[15, 4, 48], [60, 1, 12], [120, 0.5, 6]]) {
        const to = new Date(Date.parse(from) + seconds * 1000).toISOString();
        const res = await fetch(`${app.url}/api/logs/stats?${new URLSearchParams({ from, to })}${view}`);
        expect(res.status).toBe(200);
        expect.soft((await res.json()).summary).toMatchObject({ requests: 1, total_tokens: 12, average_rpm: rpm, average_tpm: tpm });
      }
    }
  });

  it("validates calendar dates without rejecting leap years or timezone offsets", async () => {
    const app = await startApp();
    for (const endpoint of ["stats", "recent"]) {
      for (const from of ["2026-02-30T00:00:00Z", "2025-02-29T00:00:00Z", "1900-02-29T00:00:00Z",
        "2026-04-31T00:00:00Z", "2026-11-20T24:00:00Z", "2026-11-20T00:00:00+24:00"]) {
        const response = await fetch(`${app.url}/api/logs/${endpoint}?${new URLSearchParams({ from,
          to: Number.isFinite(Date.parse(from)) ? new Date(Date.parse(from) + 3600000).toISOString() : "2026-11-21T00:00:00Z" })}`);
        expect(response.status, `${endpoint}: ${from}`).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("RFC 3339") });
      }
      for (const from of ["2024-02-29T23:59:59.123Z", "2000-02-29T00:00:00+08:00",
        "0096-02-29T00:00:00-04:30", "2026-04-30T23:59:59+05:45"]) {
        const response = await fetch(`${app.url}/api/logs/${endpoint}?${new URLSearchParams({ from,
          to: new Date(Date.parse(from) + 3600000).toISOString() })}`);
        expect(response.status, `${endpoint}: ${from}`).toBe(200);
        const result = await response.json();
        if (endpoint === "stats") expect(result.range.from).toBe(new Date(Date.parse(from)).toISOString());
        else expect(result.logs).toEqual([]);
      }
    }
  });

  it("applies the selected timezone's calendar dates to statistics and log drilldowns", async () => {
    const app = await startApp();
    const from = "2026-10-15T04:00:00.000Z";
    const to = "2026-11-15T05:00:00.000Z"; // New York's 31 dates include the fall-back hour.
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO request_logs (time, route, method, path, status, duration_ms, upstream_host, request_id, response_model)
        VALUES (?, 'primary', 'POST', '/v1/responses', 200, 1, 'synthetic.invalid', ?, 'selected')`);
      for (const time of [Date.parse(from) - 1, Date.parse(from), Date.parse(to) - 1, Date.parse(to)]) {
        insert.run(new Date(time).toISOString(), String(time));
      }
    } finally { db.close(); }
    for (const path of ["/api/logs/stats?view=usage", "/api/logs/recent?model=selected"]) {
      async function request(fields: Record<string, string>) {
        return fetch(`${app.url}${path}&${new URLSearchParams(fields)}`);
      }
      const response = await request({ from, to, calendar_tz: "America/New_York" });
      expect(response.status).toBe(200);
      const result = await response.json();
      if (path.includes("stats")) {
        expect(result.range).toEqual({ from, to, calendar_tz: "America/New_York" });
        expect(result.summary.requests).toBe(2);
      } else {
        expect(result.logs.map((row: { time: string }) => row.time)).toEqual([new Date(Date.parse(to) - 1).toISOString(), from]);
      }
      const invalidRanges: Record<string, string>[] = [
        { from, to }, { from, to, calendar_tz: "UTC" }, { from, to, calendar_tz: "invalid/zone" }, { from, to, calendar_tz: "-04:00" },
        { from, to: "2026-11-15T05:00:00.001Z", calendar_tz: "America/New_York" },
        // Spans 32 named dates despite containing less than 31 x 24 hours.
        { from: "2026-02-15T04:59:00Z", to: "2026-03-17T04:01:00Z", calendar_tz: "America/New_York" }
      ];
      for (const fields of invalidRanges) {
        const invalid = await request(fields);
        expect(invalid.status).toBe(400);
        await invalid.arrayBuffer();
      }
      const halfHour = await request({ from: "2026-03-15T13:00:00Z", to: "2026-04-15T13:30:00Z", calendar_tz: "Australia/Lord_Howe" });
      expect(halfHour.status).toBe(200);
      await halfHour.arrayBuffer();
    }
  });

  it("preserves full statistics range fields and ignores statistics-only options on recent logs", async () => {
    const app = await startApp();
    const range = { from: "2026-08-07T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" };
    for (const overview of ["0", "1"]) {
      const response = await fetch(`${app.url}/api/logs/stats?${new URLSearchParams({ ...range, overview })}`);
      expect(response.status).toBe(200);
      expect((await response.json()).range).toEqual({ ...range, includeOverview: overview === "1" });
    }
    const recentOptions: Record<string, string>[] = [{ view: "full" }, { view: "usage", overview: "1" }];
    for (const query of recentOptions) {
      const response = await fetch(`${app.url}/api/logs/recent?${new URLSearchParams({ ...range, ...query })}`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ total: 0, logs: [] });
    }
  });
  it("reports queue saturation separately from query failures", async () => {
    const app = await startApp();
    const stats = vi.spyOn(RequestLogger.prototype, "statsAsync");
    try {
      stats.mockRejectedValueOnce(new LogStatsBusyError());
      const busy = await fetch(`${app.url}/api/logs/stats`);
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("1");
      await expect(busy.json()).resolves.toMatchObject({ error: expect.stringContaining("busy") });
      stats.mockRejectedValueOnce(new Error("synthetic SQL failure"));
      const failed = await fetch(`${app.url}/api/logs/stats`);
      expect(failed.status).toBe(500);
      await expect(failed.json()).resolves.toEqual({ error: "synthetic SQL failure" });
    } finally {
      stats.mockRestore();
    }
  });

  it("cancels abandoned statistics requests while other API routes remain usable", async () => {
    const app = await startApp();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let cancelled!: () => void;
    const stopped = new Promise<void>((resolve) => { cancelled = resolve; });
    const stats = vi.spyOn(RequestLogger.prototype, "statsAsync").mockImplementation((_options, signal) => {
      entered();
      return new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => {
          cancelled();
          reject(signal!.reason);
        }, { once: true });
      });
    });
    const controller = new AbortController();
    const pending = fetch(`${app.url}/api/logs/stats`, { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    try {
      await started;
      const health = await fetch(`${app.url}/api/health`);
      expect(health.status).toBe(200);
      await health.arrayBuffer();
      controller.abort();
      await Promise.all([rejected, stopped]);
    } finally {
      controller.abort();
      stats.mockRestore();
    }
  });

  it("returns an empty default snapshot and rejects invalid ranges", async () => {
    const primary = await startUpstream((_req, res) => res.end("{}"));
    const compact = await startUpstream((_req, res) => res.end("{}"));
    const app = await startApp(primary.url, compact.url);

    const response = await fetch(`${app.url}/api/logs/stats?overview=1`);
    expect(response.status).toBe(200);
    const stats = await response.json() as LogStatsSnapshot;
    expect(stats.summary.requests).toBe(0);
    expect(stats.trend).toEqual([]);
    expect(stats.by_host).toEqual([]);
    expect(stats.by_credential).toEqual([]);
    expect(stats.overview?.today.summary.requests).toBe(0);
    expect(stats.overview?.retained.summary.requests).toBe(0);
    expect(stats.overview?.recent.one_minute.requests).toBe(0);
    expect(stats.overview?.recent.five_minutes.average_rpm).toBe(0);
    expect(stats.range.from < stats.range.to).toBe(true);

    const compared = await fetch(`${app.url}/api/logs/stats?compare=previous&from=2026-08-07T00:00:00.000Z&to=2026-08-08T00:00:00.000Z`);
    expect(compared.status).toBe(200);
    expect(await compared.json()).toMatchObject({
      summary: { requests: 0 },
      previous: { from: "2026-08-06T00:00:00.000Z", to: "2026-08-07T00:00:00.000Z", summary: { requests: 0 } }
    });
    const withoutCompare = await fetch(`${app.url}/api/logs/stats?from=2026-08-07T00:00:00.000Z&to=2026-08-08T00:00:00.000Z`);
    expect(withoutCompare.status).toBe(200);
    expect(await withoutCompare.json()).not.toHaveProperty("previous");

    const usageCompared = await fetch(`${app.url}/api/logs/stats?view=usage&compare=previous&from=2026-08-07T00:00:00.000Z&to=2026-08-08T00:00:00.000Z`);
    expect(usageCompared.status).toBe(200);
    const usageComparedBody = await usageCompared.json();
    expect(usageComparedBody).toMatchObject({
      view: "usage",
      previous: { from: "2026-08-06T00:00:00.000Z", to: "2026-08-07T00:00:00.000Z", summary: { requests: 0, average_rpm: 0 } }
    });
    expect(usageComparedBody).not.toHaveProperty("by_status");
    expect(usageComparedBody).not.toHaveProperty("by_credential");

    const usage = await fetch(`${app.url}/api/logs/stats?view=usage`);
    expect(usage.status).toBe(200);
    const usageStats = await usage.json();
    expect(usageStats).toMatchObject({ view: "usage", summary: { requests: 0 }, overview: null });
    expect(usageStats).not.toHaveProperty("by_host");
    expect(usageStats).not.toHaveProperty("by_status");
    expect(usageStats).not.toHaveProperty("by_credential");
    expect(usageStats).not.toHaveProperty("previous");
    expect(usageStats.summary).not.toHaveProperty("duration_p95_ms");
    for (const suffix of ["view=unknown", "view=usage&overview=1", "compare=next"]) {
      const invalidView = await fetch(`${app.url}/api/logs/stats?${suffix}`);
      expect(invalidView.status).toBe(400);
      await invalidView.arrayBuffer();
    }

    const invalid = await fetch(`${app.url}/api/logs/stats?from=not-a-date`);
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({
      error: "logs stats from must be an RFC 3339 timestamp."
    });

    const dateOnly = await fetch(`${app.url}/api/logs/stats?from=2026-08-07`);
    expect(dateOnly.status).toBe(400);

    const reversed = await fetch(
      `${app.url}/api/logs/stats?from=2026-08-08T00:00:00.000Z&to=2026-08-07T00:00:00.000Z`
    );
    expect(reversed.status).toBe(400);

    const tooLong = await fetch(
      `${app.url}/api/logs/stats?from=2026-06-01T00:00:00.000Z&to=2026-08-07T00:00:00.000Z`
    );
    expect(tooLong.status).toBe(400);

    const range = { from: "2026-09-29T00:00:00+08:00", to: "2026-09-30T00:00:00+08:00" };
    const invalidDrilldowns: Record<string, string>[] = [
      { model: "exact" }, { from: range.from }, { ...range, from: "bad" },
      { ...range, to: range.from }, { ...range, from: "2026-01-01T00:00:00Z" },
      { ...range, model: "x".repeat(8193) }
    ];
    for (const query of invalidDrilldowns) {
      const result = await fetch(`${app.url}/api/logs/recent?${new URLSearchParams(query)}`);
      expect(result.status).toBe(400);
    }
    for (const model of ["", "exact + %_"]) {
      const result = await fetch(`${app.url}/api/logs/recent?${new URLSearchParams({ ...range, model })}`);
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toMatchObject({ total: 0, logs: [] });
    }
  });
});
