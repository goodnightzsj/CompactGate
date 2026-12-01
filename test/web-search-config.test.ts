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

  it.each([
    null, [], { mysearch: null }, { mysearch: { url: 1 } },
    { mysearch: { url: "file:///etc/passwd" } },
    { mysearch: { url: "https://user:secret@example.org/mcp" } },
    { tavily: { url: "https://mcp.example/mcp?api_key=secret" } },
    { mysearch: { authorization_env: "BAD-NAME" } },
    { mysearch: { tool_name: "bad name" } }
  ])("rejects malformed or credential-bearing configuration", async web_search_fallback => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await expect(store.patch({ web_search_fallback })).rejects.toThrow();
  });
});
