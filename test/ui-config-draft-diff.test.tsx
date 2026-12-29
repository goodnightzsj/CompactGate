// @vitest-environment jsdom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import type { PublicConfig } from "../src/shared/types.js";
import { ConfigPage } from "../src/ui/config/ConfigPage.js";
import { formFromConfig } from "../src/ui/config/config-form-state.js";
import type { ConfigFormState } from "../src/ui/config/types.js";
import { useConfigActions } from "../src/ui/hooks/useConfigActions.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("loads a draft diff from the server, refreshes it and shows errors", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  const config = store.toPublicConfig();
  const form = { ...formFromConfig(config), loggingKeepRecent: config.logging.keep_recent + 1 };
  const requests: Array<{ url: string; body: unknown }> = [];
  let failNext = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init?.body)) });
    if (failNext) {
      failNext = false;
      return Response.json({ error: "draft diff failed" }, { status: 400 });
    }
    return Response.json({
      changes: [{
        path: "logging.keep_recent",
        label: "日志 · 每页条数",
        current: String(config.logging.keep_recent),
        backup: String(form.loggingKeepRecent)
      }],
      truncated: false
    });
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness config={config} form={form} />));
    const load = container.querySelector<HTMLButtonElement>(".config-draft-diff-load")!;
    expect(load.textContent).toBe("查看字段差异");
    expect(load.disabled).toBe(false);
    await act(async () => load.click());
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`/api/config/diff?revision=${encodeURIComponent(config.revision)}`);
    expect(requests[0].body).toMatchObject({ logging: { keep_recent: form.loggingKeepRecent } });
    expect(container.querySelector(".config-draft-diff")?.textContent).toContain("日志 · 每页条数");
    expect(container.querySelector(".config-draft-diff")?.textContent).toContain("保存后使用草稿值");
    expect(load.textContent).toBe("刷新差异");

    failNext = true;
    await act(async () => load.click());
    expect(requests).toHaveLength(2);
    expect(container.querySelector(".config-draft-diff .error-banner")?.textContent).toContain("差异预览失败：draft diff failed");
  } finally {
    await act(async () => root.unmount());
    store.oauth.close();
  }
});

function Harness({ config, form }: { config: PublicConfig; form: ConfigFormState }) {
  const noop = () => undefined;
  const asyncNoop = async () => undefined;
  const actions = useConfigActions({
    config,
    form,
    discardDraft: noop,
    linkedCompactModel: "",
    draftRevision: 0,
    formRevision: config.revision,
    formBaseline: config,
    trackDraftWrite: (write) => write(),
    commitConfig: asyncNoop,
    applyWrittenConfig: asyncNoop,
    applyProfileConfig: asyncNoop,
    setConfig: asyncNoop,
    setForm: noop,
    refreshHealthAfterWrite: asyncNoop
  });
  return (
    <ConfigPage
      config={config}
      actions={actions}
      form={form}
      formRevision={config.revision}
      configTab="logging"
      displayScope="codex"
      onDisplayScopeChange={noop}
      hasPendingChanges
      linkedCompactModel=""
      onFormChange={noop}
      onConfigTabChange={noop}
    />
  );
}
