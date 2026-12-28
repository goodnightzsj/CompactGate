import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { validateImportCandidateShape } from "../src/ui/config/useConfigImportWorkflow.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

describe("config import logging validation", () => {
  it("accepts nullable capture directories and numeric byte limits", () => {
    expect(() =>
      validateImportCandidateShape({
        logging: {
          redact_body: true,
          persist_body: false,
          keep_recent: 200,
          capture_dir: null,
          capture_body_max_bytes: 1024,
          capture_dir_max_bytes: 2048,
          max_database_bytes: 4096
        }
      })
    ).not.toThrow();
  });

  it.each([
    ["redact_body", "yes"],
    ["capture_dir", 123],
    ["capture_body_max_bytes", "1024"],
    ["capture_dir_max_bytes", "2048"],
    ["max_database_bytes", "4096"]
  ])("rejects an invalid logging.%s type", (field, value) => {
    expect(() =>
      validateImportCandidateShape({
        logging: {
          [field]: value
        }
      })
    ).toThrow(`logging.${field}`);
  });
});

describe("config import web search fallback validation", () => {
  it("previews and imports a file containing only web_search_fallback", async () => {
    const url = "https://search.invalid/mcp";
    const config = { web_search_fallback: { mysearch: { url } } };
    expect(() => validateImportCandidateShape(config)).not.toThrow();

    const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
    try {
      await store.importConfig(config);
      expect(store.toPublicConfig().web_search_fallback?.mysearch.url).toBe(url);
    } finally { store.oauth.close(); }
  });

  it("accepts null as the explicit disabled value and removes a stored fallback on import", async () => {
    expect(() => validateImportCandidateShape({ logging: {}, web_search_fallback: null })).not.toThrow();
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "synthetic.json"));
    try {
      await store.importConfig({ web_search_fallback: { mysearch: { url: "https://search.invalid/mcp" } } });
      expect(store.toPublicConfig().web_search_fallback).toBeDefined();
      await store.importConfig({ logging: {}, web_search_fallback: null });
      expect(store.toPublicConfig().web_search_fallback).toBeUndefined();
    } finally { store.oauth.close(); }
  });

  it.each([[false], [[]], ["invalid"]])("rejects malformed web_search_fallback (%j) during preview", value => {
    expect(() => validateImportCandidateShape({ logging: {}, web_search_fallback: value }))
      .toThrow("导入字段 web_search_fallback 必须是 JSON 对象。");
  });
});
