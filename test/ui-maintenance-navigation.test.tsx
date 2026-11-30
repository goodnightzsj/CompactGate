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
const pending: Array<(response: Response) => void> = [];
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
    for (const finish of pending) finish(Response.json({ error: "Synthetic cleanup" }, { status: 503 }));
  });
  roots.clear(); pending.length = 0;
  for (const store of stores) store.oauth.close();
  stores.clear(); document.body.replaceChildren();
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});

function Harness() {
  const [page, setPage] = useState<StudioPage>("config");
  const [tab, setTab] = useState<ConfigTab>("logging");
  const { pageOutlet } = useStudioPageModels({ currentPage: page, configTab: tab,
    healthMode: page === "health", pageMode: page, onConfigTabChange: setTab });
  return <>
    <button onClick={() => setPage("health")}>leave configuration</button>
    <button onClick={() => setPage("config")}>return configuration</button>
    {page === "config" && <ConfigPage {...pageOutlet.configPage}
      displayScope="codex" onDisplayScopeChange={noop} />}
  </>;
}

function findButton(container: HTMLElement, label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === label);
}
async function click(container: HTMLElement, label: string) {
  const target = findButton(container, label);
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
}

for (const navigation of ["none", "tab", "page", "page-completion"] as const) {
  it.each(["pending", "failure", "success"] as const)(
    `retains confirmed purge ownership across ${navigation} navigation: %s`, async outcome => {
      const store = await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"));
      stores.add(store);
      const config = store.toPublicConfig();
      let writes = 0;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/config") return Response.json(config);
        if (url === "/api/health") return Response.json({ time: "synthetic" });
        if (url === "/api/oauth/accounts") return Response.json({ accounts: [] });
        if (url.startsWith("/api/logs/recent?")) return Response.json(emptyLogPage(200));
        if (url === "/api/logs/maintenance/purge-bodies") {
          expect(init?.method).toBe("POST");
          expect(JSON.parse(String(init?.body))).toEqual({ confirm: true });
          writes++;
          return new Promise<Response>(resolve => pending.push(resolve));
        }
        throw new Error(`Unexpected synthetic request: ${url}`);
      }));
      const container = document.createElement("div"); document.body.append(container);
      const root = createRoot(container); roots.add(root);
      await act(async () => root.render(<StrictMode><Harness /></StrictMode>));
      await click(container, "清理历史正文");
      await click(container, "取消");
      expect(writes).toBe(0);
      await click(container, "清理历史正文");
      await click(container, "leave configuration");
      await click(container, "return configuration");
      expect(findButton(container, "确认清理")).toBeUndefined();
      await click(container, "清理历史正文");
      const confirm = findButton(container, "确认清理")!;
      await act(async () => { confirm.click(); confirm.click(); });
      expect(writes).toBe(1);
      expect(container.textContent).toContain("正在清理并回收 SQLite 空间");
      if (navigation === "tab") {
        await act(async () => container.querySelector<HTMLButtonElement>("#config-tab-model")!.click());
        await act(async () => container.querySelector<HTMLButtonElement>("#config-tab-logging")!.click());
      } else if (navigation === "page") {
        await click(container, "leave configuration");
        await click(container, "return configuration");
      } else if (navigation === "page-completion") {
        await click(container, "leave configuration");
        if (outcome === "pending") await click(container, "return configuration");
      }
      if (outcome === "pending") {
        const restarted = findButton(container, "清理历史正文");
        if (restarted) {
          await act(async () => restarted.click());
          await click(container, "确认清理");
        }
        expect({ writes, pendingVisible: container.textContent!.includes("正在清理并回收 SQLite 空间") })
          .toEqual({ writes: 1, pendingVisible: true });
      } else if (outcome === "failure") {
        await act(async () => pending[0](Response.json({
          error: "Cleared bodies from 12 log rows; Synthetic VACUUM failure"
        }, { status: 500 })));
        if (navigation === "page-completion") await click(container, "return configuration");
        expect(container.textContent).toContain("Cleared bodies from 12 log rows; Synthetic VACUUM failure");
        await click(container, "重试");
        expect(writes).toBe(1);
        await click(container, "确认清理");
        expect(writes).toBe(2);
      } else {
        await act(async () => pending[0](Response.json({ rows_cleared: 12, row_count_before: 20, row_count_after: 20 })));
        if (navigation === "page-completion") await click(container, "return configuration");
        expect(container.textContent).toContain("已清理 12 条正文记录");
        await click(container, "关闭结果");
        await click(container, "清理历史正文");
        expect(writes).toBe(1);
        await click(container, "确认清理");
        expect(writes).toBe(2);
      }
    }
  );
}
