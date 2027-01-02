// @vitest-environment jsdom
import { Suspense, act, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../src/ui/logs/LogsPage.js", () => ({
  LogsPage: (props: { marker: string }) => <div>{props.marker}</div>
}));

import { LogsPage, preloadStudioPage } from "../src/ui/app/studio-page-chunks.js";

// The mocked module renders this marker instead of the real page props.
const MockLogsPage = LogsPage as unknown as ComponentType<{ marker: string }>;

afterEach(() => {
  document.body.replaceChildren();
});

it("still renders a page that was not preloaded", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Suspense fallback={<div>loading</div>}><MockLogsPage marker="cold-page" /></Suspense>);
  });
  await vi.waitFor(() => expect(container.textContent).toBe("cold-page"), { timeout: 2_000 });
  await act(async () => root.unmount());
});

it("renders a preloaded page synchronously without a Suspense fallback", async () => {
  preloadStudioPage("logs");
  await new Promise(resolve => setTimeout(resolve, 0));
  const container = document.createElement("div");
  document.body.append(container);
  const addedText: string[] = [];
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) addedText.push(node.textContent ?? "");
    }
  });
  observer.observe(container, { childList: true, subtree: true });
  const root = createRoot(container);
  await act(async () => {
    root.render(<Suspense fallback={<div>loading</div>}><MockLogsPage marker="loaded-page" /></Suspense>);
  });
  observer.disconnect();
  expect(container.textContent).toBe("loaded-page");
  expect(addedText).not.toContain("loading");
  await act(async () => root.unmount());
});
