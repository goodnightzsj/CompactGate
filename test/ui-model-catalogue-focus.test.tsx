// @vitest-environment jsdom
import path from "node:path";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import type { ConfigProfileScope, PublicConfig } from "../src/shared/types.js";
import { CustomSelect, type SelectOption } from "../src/ui/shared/CustomSelect.js";
import { ConfigModelPanel } from "../src/ui/config/ConfigModelPanel.js";
import { emptyForm } from "../src/ui/config/config-form-state.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

let root: Root | undefined;
let container: HTMLDivElement;
let config: PublicConfig;

function Harness({ scope }: { scope: ConfigProfileScope }) {
  const [form, setForm] = useState(emptyForm);
  return <>
    <ConfigModelPanel config={config} form={form} scope={scope} linkedCompactModel="unused"
      onFormChange={setForm} onUnlockCompactModel={() => undefined} onRestoreLinkedMode={() => undefined} />
    <output>{JSON.stringify(form)}</output>
  </>;
}

beforeEach(async () => {
  config = (await ConfigStore.load(path.join(await makeConfigDir(), "compactgate.json"))).toPublicConfig();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  root = undefined;
});

async function click(target: HTMLElement) {
  await act(async () => { target.focus(); target.click(); });
  await act(async () => vi.advanceTimersByTime(20));
}

async function key(target: Element, key: string) {
  await act(async () => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  await act(async () => vi.advanceTimersByTime(20));
}

const cases = (["codex", "claude"] as const).flatMap((scope) => [
  { scope, outcome: "same-size replacement", next: ["model-a", "model-c"], expectedFocus: "surviving-control" },
  { scope, outcome: "unchanged catalogue control", next: ["model-a", "model-b"], expectedFocus: "model-b" },
  { scope, outcome: "shorter catalogue control", next: ["model-a"], expectedFocus: "default" }
]);

it.each(cases)("$scope catalogue keyboard focus: $outcome", async ({ scope, next, expectedFocus }) => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const initial = { models: ["model-a", "model-b"], upstream_host: "synthetic.invalid", error: null };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(initial)).mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", fetcher);
  await act(async () => root!.render(<StrictMode><Harness scope={scope} /></StrictMode>));
  const load = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((item) => item.textContent?.trim() === "拉取模型")!;
  await click(load);
  const trigger = container.querySelector<HTMLButtonElement>(scope === "codex"
    ? '[aria-label^="上游模型："]' : '.claude-model-map-row [aria-haspopup="listbox"]')!;
  expect(trigger).not.toBeNull();
  const originalForm = container.querySelector("output")!.textContent;

  // Real UI sequence: refresh, open the still-available old catalogue, and
  // navigate to its final option while the second HTTP response is pending.
  await click(load);
  expect(load.disabled).toBe(true);
  expect(trigger.disabled).toBe(false);
  await click(trigger);
  expect(document.activeElement?.getAttribute("role")).toBe("option");
  await key(document.activeElement!, "End");
  const oldFocused = document.activeElement!;
  expect(oldFocused.querySelector("strong")?.textContent).toBe("model-b");
  await act(async () => release(Response.json({ ...initial, models: next })));
  await act(async () => vi.advanceTimersByTime(20));

  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls.every(([url]) => url === (scope === "codex" ? "/api/openai/models" : "/api/claude/models"))).toBe(true);
  expect(container.querySelector("output")!.textContent).toBe(originalForm);
  if (expectedFocus === "surviving-control") {
    expect(oldFocused.isConnected).toBe(false);
    expect.soft(document.activeElement === trigger || document.activeElement?.getAttribute("role") === "option",
      "Replacing a focused model must retain keyboard focus in a surviving option or its trigger").toBe(true);
    await key(document.activeElement!, "ArrowDown");
    await key(document.activeElement!, "Escape");
    expect.soft(document.querySelector('[role="listbox"]'),
      "Escape must close the refreshed catalogue without locating its trigger again").toBeNull();
    // Recovery control: explicitly focus the trigger and Escape still works.
    await act(async () => trigger.focus());
    await key(trigger, "Escape");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } else {
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelectorAll('[role="listbox"]')).toHaveLength(1);
    expect(document.activeElement?.getAttribute("role")).toBe("option");
    expect(document.activeElement?.querySelector("strong")?.textContent).toBe(expectedFocus === "default"
      ? scope === "codex" ? "跟随请求" : "手动输入"
      : expectedFocus);
    await key(document.activeElement!, "Escape");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  }
});

it.each([
  { name: "same values in a new array", next: ["a", "b", "c"], focus: "b" },
  { name: "reordered surviving option", next: ["c", "b", "a"], focus: "b" },
  { name: "moved focused option", next: ["b", "c", "a"], focus: "b" },
  { name: "removed focused option", next: ["a", "d", "c"], focus: "a" },
  { name: "disabled focused option", next: ["a", "b", "c"], disable: "b", focus: "a" }
])("preserves usable keyboard focus after $name", async ({ next, disable, focus }) => {
  const change = vi.fn();
  const render = (options: SelectOption[]) => root!.render(<StrictMode><CustomSelect
    label="Model" value="a" options={options} onChange={change} /></StrictMode>);
  await act(async () => render(["a", "b", "c"].map(value => ({ value, label: value }))));
  const trigger = container.querySelector<HTMLButtonElement>("button")!;
  await click(trigger);
  await key(document.activeElement!, "ArrowDown");
  expect(document.activeElement?.textContent).toBe("b");
  await act(async () => render(next.map(value => ({ value, label: value, disabled: value === disable }))));
  await act(async () => vi.advanceTimersByTime(20));
  expect(document.activeElement?.getAttribute("role")).toBe("option");
  expect(document.activeElement?.querySelector("strong")?.textContent).toBe(focus);
  expect(change).not.toHaveBeenCalled();
  await key(document.activeElement!, "Escape");
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("cancels catalogue focus recovery when focus leaves the select", async () => {
  const render = (values: string[]) => root!.render(<StrictMode><CustomSelect label="Model" value="a"
    options={values.map(value => ({ value, label: value }))} onChange={() => undefined} />
    <button id="outside">Next field</button></StrictMode>);
  await act(async () => render(["a", "b"]));
  await click(container.querySelector<HTMLButtonElement>(".custom-select-trigger")!);
  await key(document.activeElement!, "End");
  await act(async () => render(["a", "c"]));
  const outside = container.querySelector<HTMLButtonElement>("#outside")!;
  await act(async () => outside.focus());
  await act(async () => vi.advanceTimersByTime(20));
  expect(document.activeElement).toBe(outside);
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

