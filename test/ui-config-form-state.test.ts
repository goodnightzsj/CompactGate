import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { applyDraftToConfigExport } from "./helpers/draft-config-export.js";
import {
  changedConfigAreas,
  changedConfigFieldGroups,
  changedConfigTabs,
  emptyForm,
  formAfterConfigImport,
  formAfterConfigWrite,
  formFromConfig,
  formToPatch,
  formToProfilePatch,
  isFormDirty
} from "../src/ui/config/config-form-state.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

describe("UI config form state", () => {
  it("preserves saved recovery retention when exporting and importing a draft", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await store.patch({ primary_failover: { state_recovery_retention_hours: 24 } });
    const form = { ...formFromConfig(store.toPublicConfig()), autoSchedulePrimaryFailover: false };
    const exported = applyDraftToConfigExport(store.get(), form);
    await store.importConfig(exported);
    expect(store.get().primary_failover).toMatchObject({
      state_recovery_retention_hours: 24,
      auto_schedule: false,
      state_portability: form.primaryStatePortability
    });
  });

  it("reports changes in both clients and global settings without narrowing the saved payload", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(changedConfigAreas(config, form)).toEqual([]);
    expect(changedConfigTabs(config, form)).toEqual([]);
    expect(changedConfigFieldGroups(config, form)).toEqual([]);
    const reordered = Object.fromEntries(Object.entries(form).reverse()) as typeof form;
    expect(isFormDirty(config, reordered)).toBe(false);
    expect(changedConfigAreas(config, reordered)).toEqual([]);
    expect(changedConfigTabs(config, reordered)).toEqual([]);
    expect(changedConfigFieldGroups(config, reordered)).toEqual([]);
    expect(changedConfigAreas(config, { ...form, codexPrimaryApiKey: "  " })).toEqual([]);
    expect(changedConfigTabs(config, { ...form, codexPrimaryApiKey: "  " })).toEqual([]);

    const draft = {
      ...form,
      primaryModelOverride: "codex-draft",
      claudeModelMap: { ...form.claudeModelMap, sonnet: "claude-draft" },
      autoSchedulePrimaryFailover: !form.autoSchedulePrimaryFailover,
      loggingKeepRecent: form.loggingKeepRecent + 1
    };
    expect(changedConfigAreas(config, draft)).toEqual(["Codex", "Claude", "路由策略", "日志存储"]);
    expect(changedConfigTabs(config, draft)).toEqual(["routes", "model", "logging"]);
    expect(changedConfigFieldGroups(config, draft)).toEqual([
      { tab: "routes", label: "连接与路由", fields: ["Primary 自动故障转移"] },
      { tab: "model", label: "模型", fields: ["Primary 模型覆盖", "Claude 模型映射"] },
      { tab: "logging", label: "日志存储", fields: ["每页日志条数"] }
    ]);
    expect(changedConfigFieldGroups(config, {
      ...form,
      webSearchFallback: { ...form.webSearchFallback, enabled: !form.webSearchFallback.enabled }
    })).toEqual([{ tab: "search", label: "搜索回退", fields: ["搜索回退配置"] }]);
    expect(changedConfigTabs(config, { ...form, claudeSceneMap: { ...form.claudeSceneMap, default: { ...form.claudeSceneMap.default, profile_id: "claude-a" } } })).toEqual(["routes"]);
    expect(changedConfigFieldGroups(config, {
      ...form,
      claudeSceneMap: { ...form.claudeSceneMap, default: { ...form.claudeSceneMap.default, profile_id: "claude-a" } }
    })).toEqual([{ tab: "routes", label: "连接与路由", fields: ["Claude 场景路由"] }]);
    expect(changedConfigTabs(config, { ...form, importConnectionConflict: true })).toEqual([]);
    expect(changedConfigFieldGroups(config, { ...form, importConnectionConflict: true })).toEqual([]);
    expect(formToPatch(draft)).toMatchObject({
      primary: { model_override: "codex-draft" },
      claude: { model_map: { sonnet: "claude-draft" } },
      primary_failover: { auto_schedule: !form.autoSchedulePrimaryFailover },
      logging: { keep_recent: form.loggingKeepRecent + 1 }
    });
    expect(formToPatch(draft).primary).not.toHaveProperty("api_key");
  });

  it("round-trips the listen address and reports its change area", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    const config = store.toPublicConfig();
    expect(formFromConfig(config).listen).toBe(config.listen);

    const draft = { ...formFromConfig(config), listen: " 127.0.0.1:7999 " };
    expect(formToPatch(draft).listen).toBe("127.0.0.1:7999");
    expect(changedConfigAreas(config, draft)).toEqual(["服务监听"]);
    expect(changedConfigTabs(config, draft)).toEqual(["routes"]);
    expect(changedConfigFieldGroups(config, draft)).toEqual([
      { tab: "routes", label: "连接与路由", fields: ["服务监听地址"] }
    ]);
    expect(changedConfigAreas(config, { ...formFromConfig(config), listen: ` ${config.listen} ` })).toEqual([]);
    expect(applyDraftToConfigExport(store.get(), draft).listen).toBe("127.0.0.1:7999");
    await store.patch(formToPatch(draft));
    expect(store.toPublicConfig().listen).toBe("127.0.0.1:7999");
  });

  it("serializes the primary failover auto scheduling switch", () => {
    const form = {
      ...emptyForm(),
      autoSchedulePrimaryFailover: false,
      primaryStatePortability: "recover_on_error" as const
    };

    expect(formToPatch(form)).toMatchObject({
      primary_failover: {
        auto_schedule: false,
        state_portability: "recover_on_error"
      }
    });
  });

  it("round-trips upstream protocols through patches and export drafts", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    const form = {
      ...formFromConfig(store.toPublicConfig()),
      codexPrimaryUpstreamProtocol: "anthropic_messages" as const,
      codexCompactUpstreamProtocol: "openai_chat" as const,
      claudePrimaryUpstreamProtocol: "openai_responses" as const,
      claudeCompactUpstreamProtocol: "openai_chat" as const
    };

    expect(formToPatch(form)).toMatchObject({
      primary: { upstream_protocol: "anthropic_messages" },
      compact: { upstream_protocol: "openai_chat" },
      claude: {
        primary: { upstream_protocol: "openai_responses" },
        compact: { upstream_protocol: "openai_chat" }
      }
    });
    expect(applyDraftToConfigExport(store.get(), form)).toMatchObject({
      primary: { upstream_protocol: "anthropic_messages" },
      compact: { upstream_protocol: "openai_chat" },
      claude: {
        primary: { upstream_protocol: "openai_responses" },
        compact: { upstream_protocol: "openai_chat" }
      }
    });
    expect(isFormDirty(store.toPublicConfig(), form)).toBe(true);
  });

  it("serializes hidden credential preset ids for route URL selections", () => {
    const form = {
      ...emptyForm(),
      codexPrimaryBaseUrl: "http://127.0.0.1:9051/v1",
      codexPrimaryCredentialPresetId: "codex-primary-preset",
      codexCompactBaseUrl: "http://127.0.0.1:9052/v1",
      codexCompactCredentialPresetId: "codex-compact-preset",
      claudePrimaryBaseUrl: "http://127.0.0.1:9053",
      claudePrimaryCredentialPresetId: "claude-primary-preset"
    };

    expect(formToPatch(form)).toMatchObject({
      primary: {
        base_url: "http://127.0.0.1:9051/v1",
        credential_preset_id: "codex-primary-preset"
      },
      compact: {
        base_url: "http://127.0.0.1:9052/v1",
        credential_preset_id: "codex-compact-preset"
      },
      claude: {
        primary: {
          base_url: "http://127.0.0.1:9053",
          credential_preset_id: "claude-primary-preset"
        }
      }
    });
  });

  it("serializes an empty primary model override as passthrough", () => {
    const form = {
      ...emptyForm(),
      primaryModelOverride: ""
    };

    expect(formToPatch(form)).toMatchObject({
      primary: {
        model_override: ""
      }
    });
  });

  it("keeps an empty primary model override empty when reloading config", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    await store.patch({
      primary: {
        model_override: ""
      }
    });

    expect(formFromConfig(store.toPublicConfig()).primaryModelOverride).toBe("");
  });

  it("round-trips the Primary reasoning effort through patch and export drafts", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    await store.patch({
      primary: { reasoning_effort: "high" }
    });
    const form = formFromConfig(store.toPublicConfig());

    expect(form.primaryReasoningEffort).toBe("high");
    expect(formToPatch(form).primary).toMatchObject({ reasoning_effort: "high" });
    expect(applyDraftToConfigExport(store.get(), {
      ...form,
      primaryReasoningEffort: "max"
    }).primary.reasoning_effort).toBe("max");
    expect(isFormDirty(store.toPublicConfig(), form)).toBe(false);
    expect(isFormDirty(store.toPublicConfig(), {
      ...form,
      primaryReasoningEffort: "low"
    })).toBe(true);
  });

  it("round-trips request timeouts and reports their change area", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await store.patch({ timeouts: { primary_ms: 30000, compact_ms: 60000, claude_ms: 90000 } });
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(form).toMatchObject({ timeoutPrimaryMs: 30000, timeoutCompactMs: 60000, timeoutClaudeMs: 90000 });
    expect(isFormDirty(config, form)).toBe(false);
    const draft = { ...form, timeoutPrimaryMs: 45000 };
    expect(formToPatch(draft).timeouts).toEqual({ primary_ms: 45000, compact_ms: 60000, claude_ms: 90000 });
    expect(changedConfigAreas(config, draft)).toEqual(["请求超时"]);
    expect(changedConfigTabs(config, draft)).toEqual(["routes"]);
    expect(changedConfigFieldGroups(config, draft)).toEqual([
      { tab: "routes", label: "连接与路由", fields: ["Codex 主路由超时 (ms)"] }
    ]);
    expect(applyDraftToConfigExport(store.get(), draft).timeouts.primary_ms).toBe(45000);
  });

  it("round-trips bounded logging storage settings in readable units", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    await store.patch({
      logging: {
        redact_body: false,
        persist_body: false,
        keep_recent: 321,
        capture_dir: "./captures",
        capture_body_max_bytes: 2 * 1024 * 1024,
        capture_dir_max_bytes: 12 * 1024 * 1024 * 1024,
        max_database_bytes: 768 * 1024 * 1024
      }
    });
    const config = store.toPublicConfig();
    const form = formFromConfig(config);

    expect(form).toMatchObject({
      loggingPersistBody: false,
      loggingKeepRecent: 321,
      loggingCaptureDir: "./captures",
      loggingCaptureBodyMaxMiB: 2,
      loggingCaptureDirMaxGiB: 12,
      loggingMaxDatabaseMiB: 768
    });
    expect(formToPatch(form)).toMatchObject({
      logging: {
        persist_body: false,
        keep_recent: 321,
        capture_dir: "./captures",
        capture_body_max_bytes: 2 * 1024 * 1024,
        capture_dir_max_bytes: 12 * 1024 * 1024 * 1024,
        max_database_bytes: 768 * 1024 * 1024
      }
    });
    expect(formToPatch(form).logging).not.toHaveProperty("redact_body");
    expect(applyDraftToConfigExport(store.get(), form).logging.redact_body).toBe(false);
    expect(isFormDirty(config, form)).toBe(false);
    expect(isFormDirty(config, { ...form, loggingKeepRecent: 322 })).toBe(true);
  });
});

describe("UI web search fallback form state", () => {
  it("round-trips the fallback block, reports its area and removes it when disabled", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    const pristine = formFromConfig(store.toPublicConfig());
    expect(pristine.webSearchFallback).toEqual({
      enabled: false,
      onError: "unsupported",
      maxSearches: 4,
      mysearch: { url: "", authorizationEnv: "", toolName: "search" },
      tavily: { url: "", authorizationEnv: "", toolName: "tavily_search" }
    });
    expect(isFormDirty(store.toPublicConfig(), pristine)).toBe(false);
    expect(formToPatch(pristine).web_search_fallback).toBeNull();

    const draft = {
      ...pristine,
      webSearchFallback: {
        enabled: true,
        onError: "search_failure" as const,
        maxSearches: 8,
        mysearch: { url: " http://127.0.0.1:8765/mcp ", authorizationEnv: " MYSEARCH_TOKEN ", toolName: "" },
        tavily: { url: "https://mcp.example/mcp", authorizationEnv: "TAVILY_API_KEY", toolName: "tavily_search" }
      }
    };
    expect(changedConfigAreas(store.toPublicConfig(), draft)).toEqual(["搜索回退"]);
    expect(changedConfigTabs(store.toPublicConfig(), draft)).toEqual(["search"]);
    const patch = formToPatch(draft);
    expect(patch.web_search_fallback).toEqual({
      mysearch: { url: "http://127.0.0.1:8765/mcp", authorization_env: "MYSEARCH_TOKEN", tool_name: "search" },
      tavily: { url: "https://mcp.example/mcp", authorization_env: "TAVILY_API_KEY", tool_name: "tavily_search" },
      on_error: "search_failure",
      max_searches: 8
    });
    expect(applyDraftToConfigExport(store.get(), draft).web_search_fallback).toEqual(patch.web_search_fallback);

    await store.patch(patch);
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(form.webSearchFallback).toEqual({
      enabled: true,
      onError: "search_failure",
      maxSearches: 8,
      mysearch: { url: "http://127.0.0.1:8765/mcp", authorizationEnv: "MYSEARCH_TOKEN", toolName: "search" },
      tavily: { url: "https://mcp.example/mcp", authorizationEnv: "TAVILY_API_KEY", toolName: "tavily_search" }
    });
    expect(isFormDirty(config, form)).toBe(false);

    const disabled = { ...form, webSearchFallback: { ...form.webSearchFallback, enabled: false } };
    expect(isFormDirty(config, disabled)).toBe(true);
    expect(changedConfigAreas(config, disabled)).toEqual(["搜索回退"]);
    expect(formToPatch(disabled).web_search_fallback).toBeNull();
    expect(applyDraftToConfigExport(store.get(), disabled)).not.toHaveProperty("web_search_fallback");
    await store.patch(formToPatch(disabled));
    expect(store.toPublicConfig().web_search_fallback).toBeUndefined();
    expect(isFormDirty(store.toPublicConfig(), formFromConfig(store.toPublicConfig()))).toBe(false);
  });

  it("requires an endpoint URL when enabled and clamps or omits the search limit", () => {
    const base = emptyForm();
    const enabled = {
      ...base,
      webSearchFallback: { ...base.webSearchFallback, enabled: true, maxSearches: 99 }
    };
    expect(() => formToPatch(enabled)).toThrow("至少填写 MySearch 或 Tavily 的 MCP 端点 URL");
    const withUrl = {
      ...enabled,
      webSearchFallback: {
        ...enabled.webSearchFallback,
        mysearch: { url: "https://search.invalid/mcp", authorizationEnv: "", toolName: "" }
      }
    };
    expect(formToPatch(withUrl).web_search_fallback).toEqual({
      mysearch: { url: "https://search.invalid/mcp", authorization_env: "", tool_name: "search" },
      tavily: { url: "", authorization_env: "", tool_name: "tavily_search" },
      on_error: "unsupported",
      max_searches: 16
    });
    const blankLimit = {
      ...withUrl,
      webSearchFallback: { ...withUrl.webSearchFallback, maxSearches: "" as const }
    };
    expect(formToPatch(blankLimit).web_search_fallback).toEqual({
      mysearch: { url: "https://search.invalid/mcp", authorization_env: "", tool_name: "search" },
      tavily: { url: "", authorization_env: "", tool_name: "tavily_search" },
      on_error: "unsupported"
    });
  });

  it("keeps search fallback edits independent from connection import conflicts", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const before = store.toPublicConfig();
    const pristine = formFromConfig(before);
    const draft = {
      ...pristine,
      webSearchFallback: {
        ...pristine.webSearchFallback,
        enabled: true,
        mysearch: { url: "https://search.invalid/mcp", authorizationEnv: "", toolName: "search" }
      }
    };
    const next = formAfterConfigImport(draft, pristine, before);
    expect(next.importConnectionConflict).toBe(false);
    expect(next.webSearchFallback.enabled).toBe(true);
  });
});

describe("UI key pool form state", () => {
  it("round-trips key entries through the patch with empty secrets meaning unchanged", async () => {
    const dir = await makeConfigDir();
    const storeWithPool = await ConfigStore.load(path.join(dir, "compactgate.json"));
    // Seed a stored pool through the real merge path.
    const patched = await storeWithPool.patch({
      primary: {
        ...storeWithPool.get().primary,
        api_keys: [
          { id: "saved-1", label: "主号", api_key: "sk-stored", enabled: true },
          { id: "saved-2", label: "备用", api_key: "sk-spare", enabled: false }
        ]
      }
    });
    if (!("primary" in patched)) {
      throw new Error("Expected patched config.");
    }

    const form = formFromConfig(storeWithPool.toPublicConfig());
    expect(form.codexPrimaryApiKeys).toEqual([
      { id: "saved-1", label: "主号", apiKey: "", enabled: true, priority: 0, tail: "ored" },
      { id: "saved-2", label: "备用", apiKey: "", enabled: false, priority: 0, tail: "pare" }
    ]);

    // Typing a new secret for the first entry and adding a third.
    const dirty = {
      ...form,
      codexPrimaryApiKeys: [
        { ...form.codexPrimaryApiKeys[0], apiKey: "sk-rotated" },
        form.codexPrimaryApiKeys[1],
        { id: "draft-3", label: "新钥匙", apiKey: "sk-new", enabled: true, priority: 0, tail: "" }
      ],
      codexPrimaryKeyStrategy: "spread" as const,
      codexPrimaryStickyReserveSeconds: 300
    };

    const patch = formToPatch(dirty);
    expect(patch.primary.api_keys).toEqual([
      // Stored secret travels as absent so the server inherits by id.
      { id: "saved-1", label: "主号", enabled: true, priority: 0, api_key: "sk-rotated" },
      { id: "saved-2", label: "备用", enabled: false, priority: 0 },
      { id: "draft-3", label: "新钥匙", enabled: true, priority: 0, api_key: "sk-new" }
    ]);
    expect(patch.primary).toMatchObject({
      key_strategy: "spread",
      sticky_reserve_seconds: 300
    });
    expect(isFormDirty(storeWithPool.toPublicConfig(), dirty)).toBe(true);

    // The export baseline keeps the stored secret for the untouched entry.
    expect(applyDraftToConfigExport(storeWithPool.get(), dirty)).toMatchObject({
      primary: {
        key_strategy: "spread",
        api_keys: [
          { id: "saved-1", label: "主号", api_key: "sk-rotated", enabled: true },
          { id: "saved-2", label: "备用", api_key: "sk-spare", enabled: false },
          { id: "draft-3", label: "新钥匙", api_key: "sk-new", enabled: true }
        ]
      }
    });
  });

  it("defaults the pool to an empty list in the pristine form", () => {
    const form = emptyForm();

    expect(form.codexPrimaryApiKeys).toEqual([]);
    expect(form.codexPrimaryKeyStrategy).toBe("fill_first");
    expect(form.codexPrimaryRotationOptOut).toBe(false);
    expect(form.codexPrimaryStickyReserveSeconds).toBe(0);
    expect(formToPatch(form).primary.api_keys).toEqual([]);
  });

  it("round-trips Claude scene routing and the long-context threshold through drafts", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    const saved = await store.saveProfile("claude", "Claude Main", {
      claude: { primary: { base_url: "http://127.0.0.1:9301" } }
    });
    const profileId = saved.profile_scopes?.claude?.profiles?.[0]?.id ?? "";
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(form.claudeSceneMap.background).toEqual({ profile_id: "", model: "" });
    expect(form.claudeLongContextBytes).toBe(0);

    const draft = {
      ...form,
      claudeSceneMap: {
        ...form.claudeSceneMap,
        background: { profile_id: profileId, model: "haiku-draft" },
        thinking: { profile_id: "", model: "think-draft" }
      },
      claudeLongContextBytes: 4096
    };
    expect(changedConfigAreas(config, draft)).toEqual(["Claude"]);
    expect(isFormDirty(config, draft)).toBe(true);
    expect(formToPatch(draft).claude).toMatchObject({
      scene_map: {
        background: { profile_id: profileId, model: "haiku-draft" },
        thinking: { profile_id: "", model: "think-draft" },
        default: { profile_id: "", model: "" }
      },
      long_context_bytes: 4096
    });
    expect(formToProfilePatch(draft, "claude")).toMatchObject({
      claude: {
        scene_map: { background: { profile_id: profileId, model: "haiku-draft" } },
        long_context_bytes: 4096
      }
    });
    const exported = applyDraftToConfigExport(store.get(), draft);
    expect(exported.claude.scene_map.background).toEqual({ profile_id: profileId, model: "haiku-draft" });
    expect(exported.claude.long_context_bytes).toBe(4096);
    expect(formToPatch({ ...draft, claudeLongContextBytes: "" }).claude.long_context_bytes).toBe(0);
    expect(formToPatch({ ...draft, claudeLongContextBytes: 999_999_999 }).claude.long_context_bytes).toBe(104_857_600);
    expect(formToPatch({ ...draft, claudeLongContextBytes: -5 }).claude.long_context_bytes).toBe(0);
  });

  it("merges Claude scene edits per field after a concurrent config write", async () => {
    const dir = await makeConfigDir();
    const store = await ConfigStore.load(path.join(dir, "compactgate.json"));
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    const submitted = {
      ...form,
      claudeSceneMap: {
        ...form.claudeSceneMap,
        background: { profile_id: "", model: "submitted-model" }
      }
    };
    const draft = {
      ...submitted,
      claudeSceneMap: {
        ...submitted.claudeSceneMap,
        thinking: { profile_id: "", model: "draft-think" }
      },
      claudeLongContextBytes: 2048
    };
    await store.patch({
      claude: {
        scene_map: {
          background: { profile_id: "", model: "server-model" },
          web_search: { profile_id: "", model: "saved-search" }
        }
      }
    });
    const after = formAfterConfigWrite(draft, submitted, store.toPublicConfig(), "save");
    expect(after.claudeSceneMap.background).toEqual({ profile_id: "", model: "server-model" });
    expect(after.claudeSceneMap.web_search).toEqual({ profile_id: "", model: "saved-search" });
    expect(after.claudeSceneMap.thinking).toEqual({ profile_id: "", model: "draft-think" });
    expect(after.claudeLongContextBytes).toBe(2048);
  });
});
