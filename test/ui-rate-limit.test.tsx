// @vitest-environment jsdom
import path from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { RateLimitEditor } from "../src/ui/config/RateLimitEditor.js";
import { ApiKeyPoolEditor } from "../src/ui/config/ApiKeyPoolEditor.js";
import { LogDecisionTimeline } from "../src/ui/logs/LogDecisionTimeline.js";
import {
  changedConfigAreas,
  changedConfigFieldGroups,
  formFromConfig,
  formToPatch,
  isFormDirty
} from "../src/ui/config/config-form-state.js";
import { rateLimitFromPolicy, rateLimitPolicyKey, rateLimitToPolicy } from "../src/ui/config/rate-limit-form.js";
import type { FormKeyPoolEntry, RateLimitFormState } from "../src/ui/config/types.js";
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

describe("rate limit form helpers", () => {
  it("round-trips rate limit policies and keys null separately", () => {
    const policy = { max_requests: 60, window_ms: 60_000 };
    expect(rateLimitFromPolicy(undefined)).toBeNull();
    expect(rateLimitFromPolicy(policy)).toEqual({ maxRequests: 60, windowMs: 60_000 });
    expect(rateLimitToPolicy(null)).toBeNull();
    expect(rateLimitToPolicy({ maxRequests: 60, windowMs: 60_000 })).toEqual(policy);
    expect(rateLimitPolicyKey({ maxRequests: 60, windowMs: 60_000 }))
      .toBe(rateLimitPolicyKey({ maxRequests: 60, windowMs: 60_000 }));
    expect(rateLimitPolicyKey(null)).toBe("");
  });

  it("loads, marks dirty, labels and patches key rate limits", async () => {
    const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
    await store.patch({
      primary: {
        api_keys: [{
          id: "k1",
          label: "备用",
          api_key: "sk-1",
          enabled: true,
          rate_limit: { max_requests: 30, window_ms: 60_000 }
        }]
      }
    });
    const config = store.toPublicConfig();
    const form = formFromConfig(config);
    expect(form.codexPrimaryApiKeys[0].rateLimit).toEqual({ maxRequests: 30, windowMs: 60_000 });
    expect(isFormDirty(config, form)).toBe(false);

    const edited = {
      ...form,
      codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => ({
        ...entry,
        rateLimit: { maxRequests: 10, windowMs: 5_000 }
      }))
    };
    expect(isFormDirty(config, edited)).toBe(true);
    expect(changedConfigAreas(config, edited)).toEqual(["Codex"]);
    expect(changedConfigFieldGroups(config, edited)).toEqual([
      { tab: "routes", label: "连接与路由", fields: ["Codex 主路由 API Key 池"] }
    ]);
    expect(formToPatch(edited).primary.api_keys?.[0].rate_limit).toEqual({
      max_requests: 10,
      window_ms: 5_000
    });

    const cleared = {
      ...form,
      codexPrimaryApiKeys: form.codexPrimaryApiKeys.map((entry) => ({ ...entry, rateLimit: null }))
    };
    expect(formToPatch(cleared).primary.api_keys?.[0].rate_limit).toBeNull();
  });
});

describe("RateLimitEditor", () => {
  it("toggles and edits the two rate limit numbers", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let current: RateLimitFormState | null = null;
    function Harness() {
      const [value, setValue] = useState<RateLimitFormState | null>(null);
      current = value;
      return <RateLimitEditor label="alpha 速率限制" value={value} onChange={setValue} />;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    const toggle = host.querySelector<HTMLInputElement>(".rate-limit-editor .model-access-toggle input")!;
    await act(async () => toggle.click());
    expect(current as RateLimitFormState | null).toEqual({ maxRequests: 60, windowMs: 60_000 });
    const requests = host.querySelector<HTMLInputElement>('input[aria-label="alpha 速率限制窗口内最多请求数"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(requests, "12");
      requests.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect((current as RateLimitFormState | null)?.maxRequests).toBe(12);
    const windowInput = host.querySelector<HTMLInputElement>('input[aria-label="alpha 速率限制窗口时长毫秒"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(windowInput, "5000");
      windowInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect((current as RateLimitFormState | null)?.windowMs).toBe(5_000);
    await act(async () => toggle.click());
    expect(current as RateLimitFormState | null).toBeNull();
  });

  it("edits rate limits from the key pool editor and shows a collapsed badge", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let entries: FormKeyPoolEntry[] = [
      {
        id: "k1",
        label: "备用",
        apiKey: "",
        tail: "key1",
        enabled: true,
        priority: 0,
        rateLimit: { maxRequests: 30, windowMs: 60_000 }
      }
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
    const tag = host.querySelector('[data-key-id="k1"] .key-order-policy-tag');
    expect(tag?.textContent).toBe("速率 30/60000ms");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-key-id="k1"] .key-order-identity')!.click());
    const toggle = host.querySelector<HTMLInputElement>(".rate-limit-editor .model-access-toggle input")!;
    expect(toggle).not.toBeNull();
    await act(async () => toggle.click());
    expect(entries[0].rateLimit).toBeNull();
    await act(async () => toggle.click());
    expect(entries[0].rateLimit).toEqual({ maxRequests: 60, windowMs: 60_000 });
  });
});

describe("rate limit decision timeline", () => {
  it("renders skipped candidate reasons in readable form", () => {
    const markup = renderToStaticMarkup(<LogDecisionTimeline trace={{
      version: 1,
      dropped_events: 0,
      events: [
        {
          seq: 1,
          at_ms: 2,
          stage: "profile",
          outcome: "profile_selected",
          summary: "选择档案 Pool：优先级与健康评分",
          detail: { key_id: "k2", skipped: "alpha:local_rate_limited, beta:cooling" }
        }
      ]
    }} />);
    expect(markup).toContain("跳过候选：alpha（本地限流已满）、beta（冷却中）");
  });

  it("marks rate limit rejection as a failure event", () => {
    const markup = renderToStaticMarkup(<LogDecisionTimeline trace={{
      version: 1,
      dropped_events: 0,
      events: [
        { seq: 1, at_ms: 2, stage: "credential", outcome: "rate_limit_rejected", summary: "本地速率限制拒绝 alpha", detail: { max_requests: 1, window_ms: 1000, retry_after_ms: 500 } }
      ]
    }} />);
    expect(markup).toContain('data-outcome="rate_limit_rejected"');
    expect(markup).toMatch(/is-failure[^"]*"[^>]*data-outcome="rate_limit_rejected"/);
    expect(markup).toContain("rate_limit_rejected");
  });
});
