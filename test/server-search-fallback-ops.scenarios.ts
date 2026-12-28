import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { HealthResponse } from "../src/shared/types.js";
import { fetchJson, setEnv, startApp } from "./helpers/server-test-utils.js";

describe("search fallback runtime operations", () => {
  it("reports fallback readiness and env presence without exposing values", async () => {
    const app = await startApp(undefined, undefined, {
      web_search_fallback: {
        mysearch: { url: "http://127.0.0.1:9/mcp", authorization_env: "CG_TEST_MYSEARCH_TOKEN" },
        tavily: { url: "https://mcp.example/mcp", authorization_env: "CG_TEST_TAVILY_KEY", tool_name: "tavily_search" },
        on_error: "search_failure", max_searches: 6
      }
    });
    setEnv("CG_TEST_MYSEARCH_TOKEN", "synthetic-value-must-not-leak");
    delete process.env.CG_TEST_TAVILY_KEY;

    const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(body.search_fallback).toMatchObject({
      configured: true, on_error: "search_failure", max_searches: 6,
      endpoints: [
        { provider: "mysearch", url: "http://127.0.0.1:9/mcp", tool_name: "search",
          authorization_env: "CG_TEST_MYSEARCH_TOKEN", authorization_configured: true },
        { provider: "tavily", url: "https://mcp.example/mcp", tool_name: "tavily_search",
          authorization_env: "CG_TEST_TAVILY_KEY", authorization_configured: false }
      ],
      remembered_unsupported: { count: 0, latest_observed_at: null, entries: [] }
    });
    expect(JSON.stringify(body)).not.toContain("synthetic-value-must-not-leak");
  });

  it("defaults to disabled and answers env-presence with booleans only", async () => {
    const app = await startApp();
    const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(body.search_fallback).toEqual({
      configured: false, on_error: "unsupported", max_searches: 4,
      endpoints: [
        { provider: "mysearch", url: "", tool_name: "search", authorization_env: "", authorization_configured: null },
        { provider: "tavily", url: "", tool_name: "tavily_search", authorization_env: "", authorization_configured: null }
      ],
      remembered_unsupported: { count: 0, latest_observed_at: null, entries: [] }
    });

    setEnv("CG_TEST_PRESENT_ENV", "synthetic-present-value");
    delete process.env.CG_TEST_MISSING_ENV;
    const { response, body: presence } = await fetchJson<{ presence: Record<string, boolean> }>(
      `${app.url}/api/config/env-presence?names=${encodeURIComponent("CG_TEST_PRESENT_ENV, CG_TEST_MISSING_ENV,CG_TEST_PRESENT_ENV")}`,
      "GET"
    );
    expect(response.status).toBe(200);
    expect(presence).toEqual({ presence: { CG_TEST_PRESENT_ENV: true, CG_TEST_MISSING_ENV: false } });
    expect(JSON.stringify(presence)).not.toContain("synthetic-present-value");

    const { body: empty } = await fetchJson<{ presence: Record<string, boolean> }>(`${app.url}/api/config/env-presence`, "GET");
    expect(empty).toEqual({ presence: {} });

    const invalid = await fetch(`${app.url}/api/config/env-presence?names=${encodeURIComponent("BAD-NAME")}`);
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toBe("env-presence names must be valid environment variable names.");
    const tooMany = await fetch(`${app.url}/api/config/env-presence?names=${
      Array.from({ length: 17 }, (_, index) => `CG_TEST_VAR_${index}`).join(",")}`);
    expect(tooMany.status).toBe(400);
  });

  it("lists remembered scopes in health and clears them only with confirmation", async () => {
    const app = await startApp();
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"));
    try {
      const insert = db.prepare(`INSERT INTO web_search_capabilities
        (scope_hash, observed_at, route, protocol, tool_type, model, host) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      insert.run("hash-new", 1767000002000, "claude", "anthropic_messages", "web_search", "claude-x", "api.example");
      insert.run("hash-old", 1767000001000, "codex", "openai_responses", "web_search_preview", "gpt-x", "upstream.example");
    } finally { db.close(); }

    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(health.search_fallback.remembered_unsupported).toEqual({
      count: 2,
      latest_observed_at: new Date(1767000002000).toISOString(),
      entries: [
        { route: "claude", protocol: "anthropic_messages", tool_type: "web_search", model: "claude-x",
          host: "api.example", observed_at: new Date(1767000002000).toISOString() },
        { route: "codex", protocol: "openai_responses", tool_type: "web_search_preview", model: "gpt-x",
          host: "upstream.example", observed_at: new Date(1767000001000).toISOString() }
      ]
    });
    expect(JSON.stringify(health)).not.toContain("hash-new");

    for (const body of [{}, { confirm: false }, { confirm: "true" }]) {
      const unconfirmed = await fetch(`${app.url}/api/search-fallback/memory/clear`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
      });
      expect(unconfirmed.status).toBe(400);
      expect((await unconfirmed.json()).error).toBe("Search fallback memory clear requires confirm: true.");
    }

    const cleared = await fetchJson<{ cleared: number }>(`${app.url}/api/search-fallback/memory/clear`, "POST", { confirm: true });
    expect(cleared.response.status).toBe(200);
    expect(cleared.body).toEqual({ cleared: 2 });
    const { body: after } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(after.search_fallback.remembered_unsupported).toEqual({ count: 0, latest_observed_at: null, entries: [] });
  });
});
