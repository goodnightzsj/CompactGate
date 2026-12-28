// @vitest-environment jsdom
import path from "node:path";
import { act, useReducer } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import type { PublicConfig } from "../src/shared/types.js";
import { ClaudeSceneRoutingPanel } from "../src/ui/config/ClaudeSceneRoutingPanel.js";
import { RouteConfigPanel } from "../src/ui/config/RouteConfigPanel.js";
import { formFromConfig, formToPatch } from "../src/ui/config/config-form-state.js";
import { INITIAL_STUDIO_CONFIG_STATE, reduceStudioConfigState } from "../src/ui/config/studio-config-state.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

function Harness({ source }: { source: PublicConfig }) {
  const [state, dispatch] = useReducer(reduceStudioConfigState, {
    ...INITIAL_STUDIO_CONFIG_STATE,
    form: formFromConfig(source)
  });
  return (
    <>
      <ClaudeSceneRoutingPanel
        config={source}
        form={state.form}
        onFormChange={(value) => dispatch({ type: "set_form", value })}
      />
      <output>{JSON.stringify(state.form)}</output>
    </>
  );
}

function state(container: HTMLElement) {
  return JSON.parse(container.querySelector("output")!.textContent!) as ReturnType<typeof formFromConfig>;
}

function field(container: HTMLElement, label: string) {
  const found = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  expect(found, label).toBeDefined();
  return found!;
}

async function setValue(element: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function chooseProfile(container: HTMLElement, label: string, optionLabel: string) {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label^="${label}档案："]`);
  expect(trigger, label).toBeDefined();
  await act(async () => trigger!.click());
  const option = [...document.querySelectorAll<HTMLButtonElement>("[role=option]")]
    .find((item) => item.querySelector("strong")?.textContent === optionLabel);
  expect(option, optionLabel).toBeDefined();
  await act(async () => option!.click());
}

describe("Claude scene routing editor", () => {
  it("renders six scenes with profile options and the long-context threshold", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const config = store.toPublicConfig();
    const markup = renderToStaticMarkup(
      <ClaudeSceneRoutingPanel config={config} form={formFromConfig(config)} onFormChange={() => undefined} />
    );
    expect(markup).toContain("Claude 场景路由");
    expect(markup).toContain("按场景选择档案与模型");
    expect(markup).toContain("0/6 已指定");
    for (const label of ["默认对话", "长上下文", "后台任务", "网页搜索", "思考", "图片输入"]) {
      expect(markup).toContain(label);
    }
    expect(markup).toContain("后台任务档案");
    expect(markup).toContain('aria-label="后台任务档案：跟随当前档案"');
    expect(markup).not.toContain("<select");
    expect(markup).toContain('id="claude-long-context-bytes"');
    expect(markup).toContain('value="0"');

    const codexMarkup = renderToStaticMarkup(
      <RouteConfigPanel
        config={config}
        form={formFromConfig(config)}
        onFormChange={() => undefined}
        onManageOAuth={() => undefined}
        scope="codex"
      />
    );
    expect(codexMarkup).not.toContain("Claude 场景路由");
    const claudeMarkup = renderToStaticMarkup(
      <RouteConfigPanel
        config={config}
        form={formFromConfig(config)}
        onFormChange={() => undefined}
        onManageOAuth={() => undefined}
        scope="claude"
      />
    );
    expect(claudeMarkup).toContain("Claude 场景路由");
  });

  it("edits scene profile and model bindings plus the long-context threshold in the draft", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const saved = await store.saveProfile("claude", "Claude Main", {
      claude: { primary: { base_url: "http://127.0.0.1:9301" } }
    });
    const profileId = saved.profile_scopes?.claude?.profiles?.[0]?.id ?? "";
    const config = store.toPublicConfig();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness source={config} />));
      await chooseProfile(container, "后台任务", "Claude Main");
      await setValue(field(container, "后台任务模型"), "haiku-model");
      await setValue(field(container, "思考模型"), "think-model");
      await setValue(container.querySelector<HTMLInputElement>("#claude-long-context-bytes")!, "4096");

      const form = state(container);
      expect(form.claudeSceneMap.background).toEqual({ profile_id: profileId, model: "haiku-model" });
      expect(form.claudeSceneMap.thinking).toEqual({ profile_id: "", model: "think-model" });
      expect(form.claudeLongContextBytes).toBe(4096);
      expect(container.querySelector(".map-counter")?.textContent).toBe("2/6 已指定");
      expect(formToPatch(form).claude).toMatchObject({
        scene_map: {
          background: { profile_id: profileId, model: "haiku-model" },
          thinking: { profile_id: "", model: "think-model" }
        },
        long_context_bytes: 4096
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("surfaces an unknown saved profile id so it can be cleared", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    form.claudeSceneMap.background = { profile_id: "missing-profile", model: "" };
    const markup = renderToStaticMarkup(
      <ClaudeSceneRoutingPanel config={config} form={form} onFormChange={() => undefined} />
    );
    expect(markup).toContain("missing-profile（档案不存在）");
    expect(markup).toContain("1/6 已指定");
  });
});
