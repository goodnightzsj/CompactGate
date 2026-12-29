// @vitest-environment jsdom
import path from "node:path";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import type { StudioPage } from "../src/ui/app-types.js";
import { ConfigPage } from "../src/ui/config/ConfigPage.js";
import type { ConfigTab } from "../src/ui/config/types.js";
import { useStudioPageModels } from "../src/ui/app/useStudioPageModels.js";
import { emptyLogPage } from "../src/ui/logs/log-utils.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

const roots = new Set<Root>();
const stores = new Set<ConfigStore>();
const pendingResponses: Array<(response: Response) => void> = [];
const noop = () => undefined;
class SyntheticEventSource extends EventTarget { close() {} }

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", SyntheticEventSource);
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), { matches: true, media }));
});
afterEach(async () => {
  await act(async () => {
    for (const root of roots) root.unmount();
    for (const finish of pendingResponses) finish(Response.json({ error: "Synthetic final cleanup" }, { status: 503 }));
  });
  roots.clear();
  pendingResponses.length = 0;
  for (const store of stores) store.oauth.close();
  stores.clear();
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Harness() {
  const [page, setPage] = useState<StudioPage>("config");
  const [tab, setTab] = useState<ConfigTab>("portable");
  const { pageOutlet } = useStudioPageModels({ currentPage: page, configTab: tab,
    healthMode: false, pageMode: page, onConfigTabChange: setTab });
  return <>
    <button onClick={() => setPage("dashboard")}>leave configuration</button>
    <button onClick={() => setPage("config")}>return configuration</button>
    <output>{pageOutlet.pageError}</output>
    <output data-saved-count>{pageOutlet.configPage.config?.logging.keep_recent}</output>
    {page === "config" && <ConfigPage {...pageOutlet.configPage}
      displayScope="codex" onDisplayScopeChange={noop} />}
  </>;
}

async function button(container: HTMLElement, label: string) {
  const target = [...container.querySelectorAll("button")].find(item => item.textContent === label);
  expect(target, label).toBeDefined();
  return target!;
}
async function click(container: HTMLElement, label: string) {
  const target = await button(container, label);
  await act(async () => target.click());
}
async function chooseFile(container: HTMLElement, name: string, keepRecent: number) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const text = JSON.stringify({ logging: { keep_recent: keepRecent } });
  const file = { name, size: text.length, text: async () => text };
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}

for (const navigation of ["none", "tab", "page", "page-away"] as const) {
  it.each(["second-submit", "failure-feedback", "success-feedback"] as const)(
    `preserves confirmed import ownership after navigation=${navigation}, case=%s`, async check => {
      const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
      stores.add(store);
      const config = store.toPublicConfig();
      let importRequests = 0;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/config") return Response.json(config);
        if (url === "/api/health") return Response.json({ time: "synthetic" });
        if (url === "/api/oauth/accounts") return Response.json({ accounts: [] });
        if (url.startsWith("/api/logs/recent?")) return Response.json(emptyLogPage(200));
        if (url === "/api/config/import") {
          expect(init?.method).toBe("POST");
          importRequests++;
          return new Promise<Response>(resolve => pendingResponses.push(resolve));
        }
        if (url === "/api/config/import/preview") {
          expect(init?.method).toBe("POST");
          return Response.json({ changes: [], truncated: false });
        }
        throw new Error(`Unexpected synthetic request: ${url}`);
      }));
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.add(root);
      await act(async () => root.render(<StrictMode><Harness /></StrictMode>));
      await chooseFile(container, "A.json", 100);
      await click(container, "确认覆盖当前配置");
      expect(importRequests).toBe(1);
      expect(container.textContent).toContain("正在导入 A.json");
      if (navigation === "tab") {
        await act(async () => container.querySelector<HTMLButtonElement>("#config-tab-model")!.click());
        await act(async () => container.querySelector<HTMLButtonElement>("#config-tab-portable")!.click());
      } else if (navigation === "page" || navigation === "page-away") {
        await click(container, "leave configuration");
        if (navigation === "page") await click(container, "return configuration");
      }
      if (check === "failure-feedback") {
        await act(async () => pendingResponses[0](Response.json({ error: "Synthetic import failure" }, { status: 503 })));
        if (navigation === "page-away") await click(container, "return configuration");
        expect(container.textContent).toContain("导入 A.json 失败：Synthetic import failure");
      } else if (check === "success-feedback") {
        await act(async () => {
          await store.importConfig({ logging: { keep_recent: 100 } });
          pendingResponses[0](Response.json(store.toPublicConfig()));
        });
        if (navigation === "page-away") await click(container, "return configuration");
        expect(container.querySelector("[data-saved-count]")!.textContent).toBe("100");
        expect(container.textContent).toContain("A.json 导入完成");
      } else {
        if (navigation === "page-away") await click(container, "return configuration");
        await chooseFile(container, "B.json", 300);
        const confirm = [...container.querySelectorAll("button")].find(item =>
          item.textContent === "确认覆盖当前配置" || item.textContent === "等待当前导入完成…")!;
        const wasDisabled = confirm.disabled;
        await act(async () => confirm.click());
        expect({ importRequests, wasDisabled, showsPending: container.textContent!.includes("正在导入 A.json") })
          .toEqual({ importRequests: 1, wasDisabled: true, showsPending: true });
        await click(container, "leave configuration");
        await act(async () => {
          await store.importConfig({ logging: { keep_recent: 100 } });
          pendingResponses[0](Response.json(store.toPublicConfig()));
        });
        await click(container, "return configuration");
        expect(container.textContent).toContain("A.json 导入完成");
        expect(container.textContent).toContain("B.json");
        expect((await button(container, "确认覆盖当前配置")).disabled).toBe(false);
      }
    }
  );
}
