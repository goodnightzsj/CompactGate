// @vitest-environment jsdom
import path from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { AdmissionEditor } from "../src/ui/config/AdmissionEditor.js";
import { ApiKeyPoolEditor } from "../src/ui/config/ApiKeyPoolEditor.js";
import { LogDecisionTimeline } from "../src/ui/logs/LogDecisionTimeline.js";
import {
  changedConfigAreas,
  changedConfigFieldGroups,
  formFromConfig,
  formToPatch,
  isFormDirty
} from "../src/ui/config/config-form-state.js";
import { admissionFromPolicy, admissionPolicyKey, admissionToPolicy } from "../src/ui/config/admission-form.js";
import type { AdmissionFormState, FormKeyPoolEntry } from "../src/ui/config/types.js";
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

describe("admission form helpers", () => {
  it("round-trips admission policies and keys null separately", () => {
    const policy = { max_in_flight: 2, max_pending: 3, max_wait_ms: 15_000 };
    expect(admissionFromPolicy(undefined)).toBeNull();
    expect(admissionFromPolicy(policy)).toEqual({ maxInFlight: 2, maxPending: 3, maxWaitMs: 15_000 });
    expect(admissionToPolicy(null)).toBeNull();
    expect(admissionToPolicy({ maxInFlight: 2, maxPending: 3, maxWaitMs: 15_000 })).toEqual(policy);
    expect(admissionPolicyKey({ maxInFlight: 2, maxPending: 3, maxWaitMs: 15_000 }))
      .toBe(admissionPolicyKey({ maxInFlight: 2, maxPending: 3, maxWaitMs: 15_000 }));
    expect(admissionPolicyKey(null)).toBe("");
  });

  it("loads, marks dirty, labels and patches key admission limits", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await store.patch({
      primary: {
        api_keys: [{
          id: "k1",
          label: "备用",
          api_key: "sk-1",
          enabled: true,
          admission: { max_in_flight: 2, max_pending: 4, max_wait_ms: 30_000 }
        }]
      }
    });
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(form.codexPrimaryApiKeys[0].admission).toEqual({ maxInFlight: 2, maxPending: 4, maxWaitMs: 30_000 });
    expect(isFormDirty(config, form)).toBe(false);

    const edited = {
      ...form,
      codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => ({
        ...entry,
        admission: { maxInFlight: 3, maxPending: 4, maxWaitMs: 30_000 }
      }))
    };
    expect(isFormDirty(config, edited)).toBe(true);
    expect(changedConfigAreas(config, edited)).toEqual(["Codex"]);
    expect(changedConfigFieldGroups(config, edited)).toEqual([
      { tab: "routes", label: "连接与路由", fields: ["Codex 主路由 API Key 池"] }
    ]);
    expect(formToPatch(edited).primary.api_keys?.[0].admission).toEqual({
      max_in_flight: 3,
      max_pending: 4,
      max_wait_ms: 30_000
    });

    const cleared = {
      ...form,
      codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => ({ ...entry, admission: null }))
    };
    expect(formToPatch(cleared).primary.api_keys?.[0].admission).toBeNull();
  });
});

describe("AdmissionEditor", () => {
  it("toggles and edits the three admission numbers", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let current: AdmissionFormState | null = null;
    function Harness() {
      const [value, setValue] = useState<AdmissionFormState | null>(null);
      current = value;
      return <AdmissionEditor label="alpha 并发准入" value={value} onChange={setValue} />;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    const toggle = host.querySelector<HTMLInputElement>(".admission-editor .model-access-toggle input")!;
    await act(async () => toggle.click());
    expect(current as AdmissionFormState | null).toEqual({ maxInFlight: 1, maxPending: 4, maxWaitMs: 30_000 });
    const inFlight = host.querySelector<HTMLInputElement>('input[aria-label="alpha 并发准入最大并发"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(inFlight, "3");
      inFlight.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect((current as AdmissionFormState | null)?.maxInFlight).toBe(3);
    await act(async () => toggle.click());
    expect(current as AdmissionFormState | null).toBeNull();
  });

  it("edits admission limits from the key pool editor", async () => {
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
    await act(async () => host.querySelector<HTMLButtonElement>('[data-key-id="k1"] .key-order-identity')!.click());
    const toggle = host.querySelector<HTMLInputElement>(".admission-editor .model-access-toggle input")!;
    expect(toggle).not.toBeNull();
    await act(async () => toggle.click());
    expect(entries[0].admission).toEqual({ maxInFlight: 1, maxPending: 4, maxWaitMs: 30_000 });
  });

  it("shows model override, model access and admission badges on collapsed key rows", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const entries: FormKeyPoolEntry[] = [
      {
        id: "k1",
        label: "备用",
        apiKey: "",
        tail: "key1",
        enabled: true,
        priority: 0,
        modelOverride: "gpt-key",
        modelAccess: { mode: "allowlist", modelsText: "gpt-a\ngpt-b" },
        admission: { maxInFlight: 1, maxPending: 4, maxWaitMs: 30_000 }
      },
      {
        id: "k2",
        label: "另一把",
        apiKey: "",
        tail: "key2",
        enabled: true,
        priority: 0,
        modelAccess: { mode: "denylist", modelsText: "gpt-c" },
        admission: { maxInFlight: 2, maxPending: "", maxWaitMs: 5_000 }
      }
    ];
    function Harness() {
      const [value, setValue] = useState<FormKeyPoolEntry[]>(entries);
      return <ApiKeyPoolEditor
        title="Codex 主路由" direct={{ configured: false, tail: "", priority: 0 }}
        entries={value} strategy="fill_first" rotationEnabled rotationOptOut={false} stickyReserveSeconds={0}
        onEntriesChange={setValue}
        onDirectPriorityChange={() => {}} onStrategyChange={() => {}}
        onRotationOptOutChange={() => {}} onStickyReserveChange={() => {}}
      />;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    const firstTags = [...host.querySelectorAll('[data-key-id="k1"] .key-order-policy-tag')].map((node) => node.textContent);
    expect(firstTags).toEqual(["覆盖 gpt-key", "模型访问 允许 2", "准入 1/4/30000ms"]);
    const secondTags = [...host.querySelectorAll('[data-key-id="k2"] .key-order-policy-tag')].map((node) => node.textContent);
    expect(secondTags).toEqual(["模型访问 禁止 1", "准入 2/?/5000ms"]);
  });
});

describe("admission decision timeline", () => {
  it("marks admission rejection as a failure event", () => {
    const markup = renderToStaticMarkup(<LogDecisionTimeline trace={{
      version: 1,
      dropped_events: 0,
      events: [
        { seq: 1, at_ms: 2, stage: "credential", outcome: "admission_waiting", summary: "等待密钥 alpha 准入" },
        { seq: 2, at_ms: 12, stage: "credential", outcome: "admission_rejected", summary: "准入拒绝 alpha：admission_queue_full", detail: { code: "admission_queue_full", status: 429, wait_ms: 10 } }
      ]
    }} />);
    expect(markup).toContain('data-outcome="admission_rejected"');
    expect(markup).toMatch(/is-failure[^"]*"[^>]*data-outcome="admission_rejected"/);
    expect(markup).toContain("admission_queue_full");
  });
});
