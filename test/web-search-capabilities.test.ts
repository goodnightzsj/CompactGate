import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isUnsupportedWebSearchError, WebSearchCapabilityStore, webSearchScopeHash } from "../src/server/web-search-capabilities.js";

describe("web search capability evidence", () => {
  it("does not reuse evidence written before all account headers were isolated", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new WebSearchCapabilityStore(db);
      const parts = ["codex", "synthetic-profile", "openai_responses", "web_search", "https://upstream.invalid/v1"];
      const legacy = createHash("sha256").update(JSON.stringify(["web-search-v2", ...parts])).digest("hex");
      store.rememberUnsupported(legacy);
      expect(store.unsupported(webSearchScopeHash(parts))).toBe(false);
      store.rememberUnsupported(webSearchScopeHash(parts));
      expect(store.unsupported(webSearchScopeHash(parts))).toBe(true);
    } finally { db.close(); }
  });

  it("survives reopening without persisting connection credentials", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cg-search-capability-"));
    const file = path.join(dir, "state.sqlite");
    const parts = ["codex", "profile-a", "model-a", "https://upstream.invalid/v1", "synthetic-token"];
    const key = webSearchScopeHash(parts);
    let db = new DatabaseSync(file);
    try {
      const first = new WebSearchCapabilityStore(db);
      expect(first.unsupported(key)).toBe(false);
      first.rememberUnsupported(key);
      expect(db.prepare("SELECT scope_hash FROM web_search_capabilities").get()?.scope_hash).toBe(key);
      expect(key).not.toContain("synthetic-token");
      db.close();
      db = new DatabaseSync(file);
      const reopened = new WebSearchCapabilityStore(db);
      expect(reopened.unsupported(key)).toBe(true);
      for (let index = 0; index < parts.length; index++) {
        const changed = [...parts];
        changed[index] += "-changed";
        expect(reopened.unsupported(webSearchScopeHash(changed))).toBe(false);
      }
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stores readable scope metadata without exposing the scope hash", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new WebSearchCapabilityStore(db);
      const key = webSearchScopeHash(["codex", "profile-a", "openai_responses", "web_search", "synthetic-token"]);
      store.rememberUnsupported(key, {
        route: "codex", protocol: "openai_responses", tool_type: "web_search",
        model: "gpt-5", host: "upstream.invalid"
      });
      const summary = store.remembered(10);
      expect(summary.count).toBe(1);
      expect(summary.latest_observed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(summary.entries).toEqual([{
        route: "codex", protocol: "openai_responses", tool_type: "web_search",
        model: "gpt-5", host: "upstream.invalid", observed_at: summary.latest_observed_at
      }]);
      expect(JSON.stringify(summary)).not.toContain(key);
      expect(JSON.stringify(summary)).not.toContain("synthetic-token");

      // A later probe without metadata keeps the stored descriptor.
      store.rememberUnsupported(key);
      expect(store.remembered(10).entries[0]).toMatchObject({ route: "codex", model: "gpt-5" });
    } finally { db.close(); }
  });

  it("adds metadata columns to an existing table and keeps legacy rows readable", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE web_search_capabilities (scope_hash TEXT PRIMARY KEY, observed_at INTEGER NOT NULL) WITHOUT ROWID;`);
      const key = webSearchScopeHash(["claude", "legacy"]);
      db.prepare("INSERT INTO web_search_capabilities (scope_hash, observed_at) VALUES (?, ?)").run(key, 1767000000000);
      const store = new WebSearchCapabilityStore(db);
      expect(store.unsupported(key)).toBe(true);
      expect(store.remembered(10)).toEqual({
        count: 1,
        latest_observed_at: new Date(1767000000000).toISOString(),
        entries: [{
          route: null, protocol: null, tool_type: null, model: null, host: null,
          observed_at: new Date(1767000000000).toISOString()
        }]
      });
      store.rememberUnsupported(key, {
        route: "claude", protocol: "anthropic_messages", tool_type: "web_search",
        model: "claude-x", host: "api.invalid"
      });
      expect(store.remembered(10).entries[0]).toMatchObject({ route: "claude", model: "claude-x", host: "api.invalid" });
    } finally { db.close(); }
  });

  it("bounds remembered entries and clears persisted and in-process evidence", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new WebSearchCapabilityStore(db);
      for (const suffix of ["a", "b", "c"]) {
        store.rememberUnsupported(webSearchScopeHash([suffix]), {
          route: "codex", protocol: "openai_responses", tool_type: "web_search", model: suffix, host: "upstream.invalid"
        });
      }
      const summary = store.remembered(2);
      expect(summary.count).toBe(3);
      expect(summary.entries).toHaveLength(2);
      expect(store.clearRemembered()).toBe(3);
      expect(store.remembered(10)).toEqual({ count: 0, latest_observed_at: null, entries: [] });
      expect(store.clearRemembered()).toBe(0);

      const signal = new AbortController().signal;
      const release = await store.acquireProbe("supported-scope", signal);
      release(true);
      store.clearRemembered();
      const reopened = store.acquireProbe("supported-scope", signal);
      let secondResolved = false;
      const second = store.acquireProbe("supported-scope", signal).then(() => { secondResolved = true; });
      await Promise.resolve();
      expect(secondResolved).toBe(false);
      (await reopened)(true);
      await second;
      expect(secondResolved).toBe(true);
    } finally { db.close(); }
  });

  it.each([
    'unsupported for this wire format: server tool "web_search" (type "web_search_20250305") cannot run on this upstream',
    "Tool type web_search_preview is not supported with this model.",
    "Tool type web_search_preview_2025_03_11 is not supported with this model.",
    "This model does not support the web_search tool.",
    "Unsupported tool type: web_search for this model",
    "Unsupported tool type: web_search"
  ])("learns an explicit native search rejection: %s", message => {
    expect(isUnsupportedWebSearchError(400, { error: { message, type: "invalid_request_error" } })).toBe(true);
  });

  it.each([
    [401, "web_search is not supported"],
    [429, "web_search is not supported"],
    [500, "web_search is not supported"],
    [400, "unsupported web_search allowed_domains parameter"],
    [400, "Unsupported parameter 'external_web_access' for tool 'web_search'."],
    [400, "Unsupported tool type: image_generation. Available tools: web_search."],
    [400, "web_search authentication is not supported"],
    [400, "invalid web_search arguments"],
    [400, "Unsupported web_search arguments"],
    [400, "Unsupported web_search.filters"],
    [400, "unsupported function calling"],
    [400, "模型服务调用失败"]
  ])("does not learn unrelated errors (%i, %s)", (status, message) => {
    expect(isUnsupportedWebSearchError(status as number, { error: { message } })).toBe(false);
  });

  it.each([
    { param: "tools[0].external_web_access" }, { code: "unsupported_parameter" },
    { code: "unsupported_argument" }, { code: "insufficient_quota" }
  ])("honors structured error details even when prose blames the tool", detail => {
    expect(isUnsupportedWebSearchError(400, { error: { message: "web_search is not supported", ...detail } })).toBe(false);
  });
});
