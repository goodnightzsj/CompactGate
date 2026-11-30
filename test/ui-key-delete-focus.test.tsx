// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ApiKeyPoolEditor } from "../src/ui/config/ApiKeyPoolEditor.js";
import type { FormKeyPoolEntry } from "../src/ui/config/types.js";
import { DIRECT_API_KEY_ID } from "../src/shared/api-key-priority.js";

let root: Root | undefined;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

async function renderEditor(saved: boolean, options: {
  count?: number; index?: number; direct?: boolean; moveFocus?: boolean;
} = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  function Harness() {
    const [entries, setEntries] = useState<FormKeyPoolEntry[]>(Array.from({ length: options.count ?? 1 }, (_, index) =>
      ({ id: `key-fixture-${index}`, label: `Synthetic ${index}`, apiKey: saved ? "" : "synthetic-key",
        tail: saved ? "key1" : "", enabled: true, priority: 3 - index })));
    return <><button data-testid="outside">Other field</button>
      <ApiKeyPoolEditor title="Codex 主路由" direct={{ configured: options.direct ?? false, tail: "", priority: 4 }}
      entries={entries} strategy="fill_first" rotationEnabled rotationOptOut={false} stickyReserveSeconds={0}
      onEntriesChange={(next) => {
        setEntries(next);
        if (options.moveFocus) host.querySelector<HTMLButtonElement>('[data-testid="outside"]')!.focus();
      }} onDirectPriorityChange={() => {}} onStrategyChange={() => {}}
      onRotationOptOutChange={() => {}} onStickyReserveChange={() => {}} /></>;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  const expand = host.querySelector<HTMLButtonElement>(`[data-key-id="key-fixture-${options.index ?? 0}"] .key-order-identity`)!;
  await act(async () => { expand.focus(); expand.click(); });
  return expand;
}

it.each([false, true])("returns keyboard focus inside the key editor after deleting its last key, saved=%s", async saved => {
  await renderEditor(saved);
  const remove = host.querySelector<HTMLButtonElement>(".key-order-edit-actions button")!;
  await act(async () => { remove.focus(); remove.click(); });
  if (saved) {
    expect(remove.textContent).toBe("确认删除");
    expect(document.activeElement).toBe(remove);
    await act(async () => remove.click());
  }
  expect(host.querySelector(".key-order-row")).toBeNull();
  const add = host.querySelector<HTMLButtonElement>(".key-order-footer button")!;
  expect(add.textContent).toContain("添加密钥");
  expect(document.activeElement).toBe(add);
});

it("keeps focus on the surviving row's toggle when collapsing it", async () => {
  const expand = await renderEditor(true);
  await act(async () => { expand.focus(); expand.click(); });
  expect(expand.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(expand);
});

it.each([
  { count: 3, index: 0, next: "key-fixture-1", direct: false },
  { count: 3, index: 1, next: "key-fixture-2", direct: false },
  { count: 3, index: 2, next: "key-fixture-1", direct: false },
  { count: 1, index: 0, next: DIRECT_API_KEY_ID, direct: true }
])("focuses $next after removing row $index (direct: $direct)", async options => {
  await renderEditor(false, options);
  const target = host.querySelector<HTMLButtonElement>(`[data-key-id="${options.next}"] .key-order-identity`)!;
  const remove = host.querySelector<HTMLButtonElement>(`[data-key-id="key-fixture-${options.index}"] .key-order-edit-actions button`)!;
  await act(async () => { remove.focus(); remove.click(); });
  expect(remove.isConnected).toBe(false);
  expect(document.activeElement).toBe(target);
});

it.each([false, true])("preserves focus moved outside the deleted row (during callback: %s)", async moveFocus => {
  await renderEditor(false, { moveFocus });
  const outside = host.querySelector<HTMLButtonElement>('[data-testid="outside"]')!;
  const remove = host.querySelector<HTMLButtonElement>(".key-order-edit-actions button")!;
  await act(async () => {
    (moveFocus ? remove : outside).focus();
    remove.click();
  });
  expect(remove.isConnected).toBe(false);
  expect(document.activeElement).toBe(outside);
});
