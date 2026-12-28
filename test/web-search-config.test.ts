import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

describe("web search fallback configuration", () => {
  it("is global, survives save/load and profile application, and exposes only environment names", async () => {
    const file = path.join(await makeConfigDir(), "compactgate.json");
    const store = await ConfigStore.load(file);
    expect(store.get().web_search_fallback).toBeUndefined();
    await store.patch({ web_search_fallback: {
      mysearch: { url: "http://127.0.0.1:8765/mcp", authorization_env: "MYSEARCH_TOKEN" },
      tavily: { url: "https://mcp.tavily.com/mcp/", authorization_env: "TAVILY_API_KEY" }
    } });
    const settings = store.get().web_search_fallback;
    expect(settings?.mysearch.tool_name).toBe("search");
    expect(settings?.tavily.tool_name).toBe("tavily_search");
    const profile = await store.saveProfile("codex", "Search profile", {});
    await store.applyProfile("codex", profile.profile_scopes!.codex!.profiles![0].id);
    expect(store.get().web_search_fallback).toEqual(settings);
    await store.patch({ web_search_fallback: { mysearch: { tool_name: "mysearch_search" } } });
    expect(store.get().web_search_fallback?.mysearch.url).toBe(settings?.mysearch.url);
    const reloaded = await ConfigStore.load(file);
    expect(reloaded.toPublicConfig().web_search_fallback).toEqual(store.get().web_search_fallback);
  });

  it("defaults and merges the native failure policy and search limit", async () => {
    const file = path.join(await makeConfigDir(), "compactgate.json");
    const store = await ConfigStore.load(file);
    await store.patch({ web_search_fallback: { mysearch: { url: "http://127.0.0.1:8765/mcp" } } });
    expect(store.get().web_search_fallback).toMatchObject({ on_error: "unsupported", max_searches: 4 });
    await store.patch({ web_search_fallback: { on_error: "search_failure", max_searches: 8 } });
    expect(store.get().web_search_fallback).toMatchObject({ on_error: "search_failure", max_searches: 8 });
    expect(store.get().web_search_fallback?.mysearch.url).toBe("http://127.0.0.1:8765/mcp");
    await store.patch({ web_search_fallback: { on_error: "always" } });
    expect(store.get().web_search_fallback).toMatchObject({ on_error: "always", max_searches: 8 });
    const reloaded = await ConfigStore.load(file);
    expect(reloaded.toPublicConfig().web_search_fallback).toMatchObject({ on_error: "always", max_searches: 8 });
  });

  it("removes the block when a patch sends null and keeps it absent across reload", async () => {
    const file = path.join(await makeConfigDir(), "compactgate.json");
    const store = await ConfigStore.load(file);
    await store.patch({ web_search_fallback: {
      mysearch: { url: "http://127.0.0.1:8765/mcp", authorization_env: "MYSEARCH_TOKEN" },
      on_error: "search_failure", max_searches: 8
    } });
    expect(store.get().web_search_fallback?.on_error).toBe("search_failure");

    await store.patch({ web_search_fallback: null });
    expect(store.get().web_search_fallback).toBeUndefined();
    expect(store.toPublicConfig().web_search_fallback).toBeUndefined();
    expect(Object.hasOwn(store.get(), "web_search_fallback")).toBe(false);
    const reloaded = await ConfigStore.load(file);
    expect(reloaded.get().web_search_fallback).toBeUndefined();

    await store.patch({ web_search_fallback: { tavily: { url: "https://mcp.example/mcp" } } });
    expect(store.get().web_search_fallback).toMatchObject({
      mysearch: { url: "", authorization_env: "", tool_name: "search" },
      tavily: { url: "https://mcp.example/mcp", authorization_env: "", tool_name: "tavily_search" },
      on_error: "unsupported", max_searches: 4
    });
  });

  it.each([
    [], { mysearch: null }, { mysearch: { url: 1 } },
    { mysearch: { url: "file:///etc/passwd" } },
    { mysearch: { url: "https://user:secret@example.org/mcp" } },
    { tavily: { url: "https://mcp.example/mcp?api_key=secret" } },
    { mysearch: { authorization_env: "BAD-NAME" } },
    { mysearch: { tool_name: "bad name" } },
    { mysearch: { url: "http://127.0.0.1:8765/mcp" }, on_error: "sometimes" },
    { mysearch: { url: "http://127.0.0.1:8765/mcp" }, on_error: null },
    { mysearch: { url: "http://127.0.0.1:8765/mcp" }, max_searches: 0 },
    { mysearch: { url: "http://127.0.0.1:8765/mcp" }, max_searches: 17 },
    { mysearch: { url: "http://127.0.0.1:8765/mcp" }, max_searches: 2.5 },
    { mysearch: { url: "http://127.0.0.1:8765/mcp" }, max_searches: "8" }
  ])("rejects malformed or credential-bearing configuration", async web_search_fallback => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await expect(store.patch({ web_search_fallback })).rejects.toThrow();
  });
});
