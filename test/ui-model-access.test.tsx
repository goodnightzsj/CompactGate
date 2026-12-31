// @vitest-environment jsdom
import path from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { ApiKeyPoolEditor } from "../src/ui/config/ApiKeyPoolEditor.js";
import {
  changedConfigAreas,
  changedConfigFieldGroups,
  changedConfigTabs,
  formFromConfig,
  formToPatch,
  isFormDirty
} from "../src/ui/config/config-form-state.js";
import { ModelAccessEditor } from "../src/ui/config/ModelAccessEditor.js";
import {
  modelAccessFromPolicy,
  modelAccessPolicyKey,
  modelAccessToPolicy,
  parseModelAccessModels
} from "../src/ui/config/model-access-form.js";
import type { FormKeyPoolEntry, ModelAccessFormState } from "../src/ui/config/types.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

let root: Root | undefined;
let host: HTMLDivElement;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("model access form helpers", () => {
  it("round-trips policies and parses one model per line or comma with dedupe", () => {
    expect(modelAccessFromPolicy(undefined)).toBeNull();
    expect(modelAccessFromPolicy({ mode: "allowlist", models: ["gpt-a", "gpt-b"] }))
      .toEqual({ mode: "allowlist", modelsText: "gpt-a\ngpt-b" });
    expect(parseModelAccessModels(" gpt-a \n\ngpt-b, gpt-a ，gpt-c ")).toEqual(["gpt-a", "gpt-b", "gpt-c"]);
    expect(modelAccessToPolicy(null)).toBeNull();
    expect(modelAccessToPolicy({ mode: "all", modelsText: "ignored" })).toEqual({ mode: "all", models: [] });
    expect(modelAccessToPolicy({ mode: "denylist", modelsText: "gpt-a, gpt-b" }))
      .toEqual({ mode: "denylist", models: ["gpt-a", "gpt-b"] });
    expect(modelAccessPolicyKey({ mode: "all", modelsText: "x" }))
      .toBe(modelAccessPolicyKey({ mode: "all", modelsText: "" }));
  });

  it("loads, marks dirty, labels and patches route and key policies", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await store.patch({
      primary: {
        model_access: { mode: "allowlist", models: ["gpt-a"] },
        api_keys: [{
          id: "k1",
          label: "备用",
          api_key: "sk-1",
          enabled: true,
          model_access: { mode: "denylist", models: ["gpt-x"] }
        }]
      }
    });
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(form.codexPrimaryModelAccess).toEqual({ mode: "allowlist", modelsText: "gpt-a" });
    expect(form.codexPrimaryApiKeys[0].modelAccess).toEqual({ mode: "denylist", modelsText: "gpt-x" });
    expect(isFormDirty(config, form)).toBe(false);
    expect(changedConfigAreas(config, form)).toEqual([]);
    expect(changedConfigTabs(config, form)).toEqual([]);

    const edited = {
      ...form,
      codexPrimaryModelAccess: { mode: "allowlist" as const, modelsText: "gpt-a\ngpt-b" },
      codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => ({
        ...entry,
        modelAccess: { mode: "all" as const, modelsText: "" }
      }))
    };
    expect(isFormDirty(config, edited)).toBe(true);
    expect(changedConfigAreas(config, edited)).toEqual(["Codex"]);
    expect(changedConfigTabs(config, edited)).toEqual(["routes"]);
    expect(changedConfigFieldGroups(config, edited)).toEqual([
      { tab: "routes", label: "连接与路由", fields: ["Codex 主路由 API Key 池", "Codex 主路由模型访问"] }
    ]);
    const patch = formToPatch(edited);
    expect(patch.primary.model_access).toEqual({ mode: "allowlist", models: ["gpt-a", "gpt-b"] });
    expect(patch.primary.api_keys?.[0].model_access).toEqual({ mode: "all", models: [] });

    const cleared = { ...form, codexPrimaryModelAccess: null, codexPrimaryApiKeys: [] };
    const clearedPatch = formToPatch(cleared);
    expect(clearedPatch.primary.model_access).toBeNull();
    expect(clearedPatch.primary.api_keys).toEqual([]);
  });

  it("loads, marks dirty and patches per-key model overrides", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await store.patch({
      primary: {
        api_keys: [{
          id: "k1",
          label: "备用",
          api_key: "sk-1",
          enabled: true,
          model_override: "gpt-key"
        }]
      }
    });
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(form.codexPrimaryApiKeys[0].modelOverride).toBe("gpt-key");
    expect(isFormDirty(config, form)).toBe(false);

    const edited = {
      ...form,
      codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => ({
        ...entry,
        modelOverride: "  gpt-other  "
      }))
    };
    expect(isFormDirty(config, edited)).toBe(true);
    expect(changedConfigAreas(config, edited)).toEqual(["Codex"]);
    expect(changedConfigFieldGroups(config, edited)).toEqual([
      { tab: "routes", label: "连接与路由", fields: ["Codex 主路由 API Key 池"] }
    ]);
    const patch = formToPatch(edited);
    expect(patch.primary.api_keys?.[0].model_override).toBe("gpt-other");

    const cleared = {
      ...form,
      codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => ({ ...entry, modelOverride: "" }))
    };
    expect(formToPatch(cleared).primary.api_keys?.[0].model_override).toBe("");
  });
});

describe("ModelAccessEditor", () => {
  it("toggles a route policy and edits mode and model names", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let current: ModelAccessFormState | null = null;
    function Harness() {
      const [value, setValue] = useState<ModelAccessFormState | null>(null);
      current = value;
      return <ModelAccessEditor label="主路由模型访问" value={value} onChange={setValue} />;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    const toggle = host.querySelector<HTMLInputElement>(".model-access-toggle input")!;
    await act(async () => toggle.click());
    expect(current as ModelAccessFormState | null).toEqual({ mode: "all", modelsText: "" });
    expect(host.querySelector(".model-access-models")).toBeNull();
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="主路由模型访问模式"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, "allowlist");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect((current as ModelAccessFormState | null)?.mode).toBe("allowlist");
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="主路由模型访问模型列表"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "gpt-a\ngpt-b");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(current as ModelAccessFormState | null).toEqual({ mode: "allowlist", modelsText: "gpt-a\ngpt-b" });
    await act(async () => toggle.click());
    expect(current as ModelAccessFormState | null).toBeNull();
  });

  it("edits a per-key policy from the key pool editor", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let entries: FormKeyPoolEntry[] = [
      { id: "k1", label: "备用", apiKey: "", tail: "key1", enabled: true, priority: 0 }
    ];
    function Harness() {
      const [value, setValue] = useState<FormKeyPoolEntry[]>(entries);
      return <ApiKeyPoolEditor
        title="Codex 主路由" direct={{ configured: false, tail: "", priority: 0 }}
        entries={value} strategy="fill_first" rotationEnabled rotationOptOut={false} stickyReserveSeconds={0}
        onEntriesChange={(next) => { entries = next; setValue(next); }}
        onDirectPriorityChange={() => {}} onStrategyChange={() => {}}
        onRotationOptOutChange={() => {}} onStickyReserveChange={() => {}}
      />;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    const expand = host.querySelector<HTMLButtonElement>('[data-key-id="k1"] .key-order-identity')!;
    await act(async () => expand.click());
    const override = host.querySelector<HTMLInputElement>('input[aria-label="备用 模型覆盖"]')!;
    expect(override).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(override, "gpt-key");
      override.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(entries[0].modelOverride).toBe("gpt-key");
    const toggle = host.querySelector<HTMLInputElement>('.key-order-edit .model-access-toggle input')!;
    expect(toggle).not.toBeNull();
    await act(async () => toggle.click());
    expect(entries[0].modelAccess).toEqual({ mode: "all", modelsText: "" });
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="备用 模型访问模式"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(select, "denylist");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(entries[0].modelAccess?.mode).toBe("denylist");
  });
});
