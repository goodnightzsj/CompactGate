// @vitest-environment jsdom
import path from "node:path";
import { act, type FormEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { useStudioPageModels } from "../src/ui/app/useStudioPageModels.js";
import { ConfigPreviewPanel } from "../src/ui/config/ConfigPreviewPanel.js";
import { emptyLogPage } from "../src/ui/logs/log-utils.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

const roots: Root[] = [];
const event = { preventDefault() {} } as FormEvent;
class TestEventSource extends EventTarget {
  static current: TestEventSource;
  constructor() { super(); TestEventSource.current = this; }
  close() {}
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", TestEventSource);
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), { media, matches: true }));
});

afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountPreview() {
  let models!: ReturnType<typeof useStudioPageModels>;
  function Harness() {
    models = useStudioPageModels({
      currentPage: "routes", configTab: "profiles", healthMode: false, pageMode: "routes", onConfigTabChange() {}
    });
    return <ConfigPreviewPanel {...models.pageOutlet.routesPage.previewPanel} />;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(<Harness />));
  return { models: () => models, container: host };
}

it("sends an explicit draft only after opting in and clears it when the draft or toggle changes", async () => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
  const config = store.toPublicConfig();
  const requests: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/config") return Response.json(config);
    if (url === "/api/health") return Response.json({ time: "healthy" });
    if (url.startsWith("/api/logs/recent?")) return Response.json(emptyLogPage(200));
    if (url === "/api/test-route") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      const draft = body.draft as { primary?: { base_url?: string } } | undefined;
      return Response.json({
        route: "primary",
        compaction_mode: null,
        detection_source: "path",
        method: "POST",
        path: "/v1/responses",
        upstream_url: `${draft?.primary?.base_url ?? "https://saved.synthetic.invalid/v1"}/responses`,
        upstream_host: draft?.primary?.base_url ? "draft.synthetic.invalid" : "saved.synthetic.invalid",
        ingress_protocol: "openai_responses",
        upstream_protocol: "openai_responses",
        translation_mode: "passthrough",
        source_model: "gpt-5.5",
        target_model: "gpt-5.5",
        body_rewritten: false,
        stream_removed: false,
        ...(draft ? { used_draft: true } : {})
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const { models, container } = await mountPreview();
  expect(models().pageOutlet.routesPage.previewPanel.draftAvailable).toBe(false);
  expect(container.querySelector(".config-preview-draft")).toBeNull();

  await act(async () => models().pageOutlet.configPage.onFormChange((form) => ({
    ...form,
    primaryModelOverride: "draft-model",
    codexPrimaryBaseUrl: "https://draft.synthetic.invalid/v1"
  })));
  expect(models().pageOutlet.routesPage.previewPanel.draftAvailable).toBe(true);
  expect(models().pageOutlet.routesPage.previewPanel.includeDraft).toBe(false);
  const checkbox = container.querySelector<HTMLInputElement>(".config-preview-draft-toggle input")!;
  expect(checkbox.checked).toBe(false);

  // Opt-out default keeps the saved-config preview request unchanged.
  await act(async () => { void models().pageOutlet.configPage.actions.previewRoute(event); });
  expect(requests[0]).not.toHaveProperty("draft");
  expect(requests[0]).not.toHaveProperty("revision");
  expect(models().pageOutlet.routesPage.previewPanel.preview?.upstream_host).toBe("saved.synthetic.invalid");

  await act(async () => { checkbox.click(); });
  expect(models().pageOutlet.routesPage.previewPanel.includeDraft).toBe(true);
  expect(models().pageOutlet.routesPage.previewPanel.preview).toBeNull();

  await act(async () => { void models().pageOutlet.configPage.actions.previewRoute(event); });
  expect(requests[1]).toMatchObject({
    revision: config.revision,
    draft: { primary: { base_url: "https://draft.synthetic.invalid/v1", model_override: "draft-model" } }
  });
  expect(models().pageOutlet.routesPage.previewPanel.preview?.used_draft).toBe(true);
  expect(container.textContent).toContain("未保存草稿");
  expect(container.textContent).toContain("基于配置页未保存草稿试算");

  // Editing the draft invalidates a preview computed from it.
  await act(async () => models().pageOutlet.configPage.onFormChange((form) => ({
    ...form,
    primaryModelOverride: "draft-model-2"
  })));
  expect(models().pageOutlet.routesPage.previewPanel.preview).toBeNull();
  await act(async () => { void models().pageOutlet.configPage.actions.previewRoute(event); });
  expect(requests[2]).toMatchObject({ draft: { primary: { model_override: "draft-model-2" } } });

  await act(async () => { checkbox.click(); });
  expect(models().pageOutlet.routesPage.previewPanel.includeDraft).toBe(false);
  expect(models().pageOutlet.routesPage.previewPanel.preview).toBeNull();
  await act(async () => { void models().pageOutlet.configPage.actions.previewRoute(event); });
  expect(requests[3]).not.toHaveProperty("draft");
  expect(models().pageOutlet.routesPage.previewPanel.preview?.used_draft).toBeUndefined();
});
