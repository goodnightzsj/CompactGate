import { renderToStaticMarkup } from "react-dom/server";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import type { PublicConfig } from "../src/shared/types.js";
import { ConfigPage, type ConfigDisplayScope } from "../src/ui/config/ConfigPage.js";
import { profileItemId } from "../src/ui/config/profile-utils.js";
import { emptyForm, formFromConfig } from "../src/ui/config/config-form-state.js";
import { CONFIG_TABS } from "../src/ui/config/config-tabs.js";
import type { ConfigFormState, ConfigTab } from "../src/ui/config/types.js";
import { useConfigActions } from "../src/ui/hooks/useConfigActions.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

function Page({ tab, scope = "codex", config = null, form: overrideForm, hasPendingChanges = false }: { tab: ConfigTab; scope?: ConfigDisplayScope; config?: PublicConfig | null; form?: ConfigFormState; hasPendingChanges?: boolean }) {
  const form = overrideForm ?? emptyForm();
  const noop = () => undefined;
  const asyncNoop = async () => undefined;
  const actions = useConfigActions({
    config, form, discardDraft: noop, linkedCompactModel: "", draftRevision: 0, formRevision: null, formBaseline: null,
    trackDraftWrite: write => write(), commitConfig: asyncNoop, applyWrittenConfig: asyncNoop,
    applyProfileConfig: asyncNoop, setConfig: asyncNoop, setForm: noop, refreshHealthAfterWrite: asyncNoop
  });
  return <ConfigPage config={config} actions={actions} form={form} configTab={tab}
    displayScope={scope} onDisplayScopeChange={noop} hasPendingChanges={hasPendingChanges}
    linkedCompactModel="" onFormChange={noop} onConfigTabChange={noop} />;
}

describe("configuration page context", () => {
  it("renders and uniquely locates every imported UTF-16 profile ID", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const ids = ["\ud800", "\ud801", "\udc00", "\ufffd", "\\ud800", "\ud83d\ude00", "ordinary-id"];
    try {
      await store.importConfig({ profiles: ids.map((id, index) => ({ id, name: "Imported " + index, config: {} })) });
      const markup = renderToStaticMarkup(<Page tab="profiles" config={store.toPublicConfig()} />);
      const elements = ids.map(id => profileItemId("codex", id));
      expect(new Set(elements).size).toBe(ids.length);
      for (const element of elements) expect(markup).toContain('id="' + element + '"');
      expect(elements.at(-1)).toBe("profile-codex-ordinary-id");
    } finally { store.oauth.close(); }
  });

  it.each(CONFIG_TABS)("keeps $id navigation and save scope intact", ({ id, title }) => {
    const markup = renderToStaticMarkup(<Page tab={id} />);
    const header = markup.split('class="config-layout"')[0];
    expect(header).toContain(`<h2>${title}</h2>`);
    expect(markup.match(/role="tab"/g)).toHaveLength(CONFIG_TABS.length);
    expect(markup).toContain(`id="config-panel-${id}" role="tabpanel" aria-labelledby="config-tab-${id}"`);
    expect(markup).not.toContain("config-scope-heading");
    if (id === "logging" || id === "portable" || id === "search") {
      expect(header).not.toContain('aria-label="配置展示客户端"');
    } else {
      expect(header).toContain('aria-label="配置展示客户端"');
      expect(header).toContain('aria-pressed="true">Codex</button>');
    }
    expect(markup.includes('aria-label="配置保存"')).toBe(id !== "portable");
    if (id !== "portable") expect(markup).toContain("保存范围：全部配置");
  });

  it("resolves the all-profiles view to Codex for connection editing", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    try {
      const markup = renderToStaticMarkup(<Page tab="routes" scope="all" config={store.toPublicConfig()} />);
      expect(markup).toContain('aria-pressed="true">Codex</button>');
      expect(markup).toContain("Codex 主路由");
      expect(markup).not.toContain("Claude 主路由");
    } finally { store.oauth.close(); }
  });

  it.each(["routes", "model"] as const)("waits for a Claude baseline before rendering %s draft fields", tab => {
    const markup = renderToStaticMarkup(<Page tab={tab} scope="claude" />);
    expect(markup).toContain("加载成功后即可编辑");
    expect(markup).not.toContain("<input");
  });

  it("marks only the tabs holding unsaved draft edits", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    try {
      const config = store.toPublicConfig();
      const form = {
        ...formFromConfig(config),
        primaryModelOverride: "draft-model",
        loggingKeepRecent: formFromConfig(config).loggingKeepRecent + 1
      };
      const markup = renderToStaticMarkup(<Page tab="model" config={config} form={form} hasPendingChanges />);
      expect(markup).toContain('id="config-tab-model"');
      expect(markup).toMatch(/id="config-tab-model"[^>]*data-dirty="true"/);
      expect(markup).toMatch(/id="config-tab-logging"[^>]*data-dirty="true"/);
      expect(markup).not.toMatch(/id="config-tab-routes"[^>]*data-dirty="true"/);
      expect(markup).not.toMatch(/id="config-tab-search"[^>]*data-dirty="true"/);
      expect(markup.match(/class="config-tab-dirty"/g)).toHaveLength(2);
      expect(markup).toContain('title="此页签有未保存改动"');
      expect(markup).toContain('class="config-draft-changes"');
      expect(markup).toContain("待应用：Codex / 日志存储");
      expect(markup).toContain("未保存改动");
      expect(markup).toContain("Primary 模型覆盖");
      expect(markup).toContain("每页日志条数");
      expect(markup).toContain('<span class="config-draft-count">2 项</span>');
      expect(markup).not.toContain("连接与路由改动");
    } finally { store.oauth.close(); }
  });

  it("omits the draft change panel when the form is clean", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    try {
      const config = store.toPublicConfig();
      const markup = renderToStaticMarkup(<Page tab="routes" config={config} form={formFromConfig(config)} />);
      expect(markup).not.toContain('class="config-draft-changes"');
      expect(markup).toContain("与已保存配置一致");
    } finally { store.oauth.close(); }
  });

  it("renders the request timeout editor beside the routes form", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    try {
      const markup = renderToStaticMarkup(<Page tab="routes" config={store.toPublicConfig()} form={formFromConfig(store.toPublicConfig())} />);
      expect(markup).toContain("请求超时 · 主路由 / 压缩 / Claude（毫秒）");
      expect(markup).toContain('id="timeout-primary-ms"');
      expect(markup).toContain('id="timeout-compact-ms"');
      expect(markup).toContain('id="timeout-claude-ms"');
      expect(markup).toContain('value="120000"');
      expect(markup).toContain("服务监听地址 · 下次启动生效");
      expect(markup).toContain('id="config-listen"');
      expect(markup).toContain('value="127.0.0.1:7865"');
    } finally { store.oauth.close(); }
  });

  it("keeps recovery entry points available without a configuration baseline", () => {
    const profiles = renderToStaticMarkup(<Page tab="profiles" />);
    expect(profiles).toContain("添加授权连接");
    const portable = renderToStaticMarkup(<Page tab="portable" />);
    expect(portable).toContain('type="file"');
    expect(portable).toContain("版本备份");
    expect(portable).not.toContain("加载成功后即可编辑");
  });
});
