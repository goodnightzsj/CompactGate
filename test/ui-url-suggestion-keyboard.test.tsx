// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RouteCredentialFields } from "../src/ui/config/RouteCredentialFields.js";

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  document.documentElement.scrollTop = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openSuggestions() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const suggestions = Array.from({ length: 24 }, (_, index) => ({
    baseUrl: `https://preset-${index}.invalid/v1`, credentialPresetId: `preset-${index}`,
    apiKeyEnv: "", storedApiKey: false, apiKeyConfigured: false,
    host: `preset-${index}.invalid`, label: `Preset ${index}`, updatedAt: "2026-11-29T00:00:00Z"
  }));
  const selected = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<RouteCredentialFields
    title="Route" badge="Primary" tone="primary" baseUrlLabel="Base URL" baseUrlHint=""
    apiKeyLabel="API key" apiKeyHint="" upstreamProtocol="openai_responses" baseUrl="" apiKey=""
    storedApiKey={false} clearApiKey={false} routeUrlSuggestions={suggestions}
    onManageOAuth={() => {}} onBaseUrlChange={() => {}} onSuggestionSelect={selected}
    onApiKeyChange={() => {}} onUpstreamProtocolChange={() => {}} onToggleClearApiKey={() => {}}
  />));
  const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  document.documentElement.scrollTop = 240;
  await act(async () => input.focus());
  return { input, suggestions, selected };
}

it.each([50, 70])("fits URL suggestions beside the input in a short viewport (top=%i)", async top => {
  vi.stubGlobal("innerWidth", 320);
  vi.stubGlobal("innerHeight", 180);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, top, 330, 44));
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(400);
  const { input } = await openSuggestions();
  const menu = document.querySelector<HTMLElement>(".route-url-suggestions")!;
  const above = top === 70;
  const offset = parseFloat(above ? menu.style.bottom : menu.style.top);
  expect(offset).toBeGreaterThan(above ? innerHeight - top : top + 44);
  expect(offset + parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(innerHeight - 12);
  expect(parseFloat(menu.style.left) + parseFloat(menu.style.width)).toBeLessThanOrEqual(innerWidth - 12);
  expect(document.activeElement).toBe(input);
});

it.each(["ArrowDown", "ArrowUp"])("keeps keyboard suggestions visible from %s without moving input focus or the page", async (firstKey) => {
  // jsdom has no layout; model a real overflowing menu at the DOM boundary.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.classList.contains("route-url-suggestions")) return new DOMRect(10, 100, 600, 230);
    if (this.classList.contains("route-url-suggestion")) {
      const menu = this.parentElement!;
      const index = [...menu.children].indexOf(this);
      return new DOMRect(18, 108 + index * 80 - menu.scrollTop, 584, 72);
    }
    return new DOMRect(10, 60, 600, 34);
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.classList.contains("route-url-suggestions") ? 228 : 0;
  });
  vi.spyOn(Element.prototype, "clientTop", "get").mockReturnValue(1);
  const { input, suggestions, selected } = await openSuggestions();
  async function press(key: string) {
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    expect(document.activeElement).toBe(input);
    expect(document.documentElement.scrollTop).toBe(240);
  }
  function expectVisible(index: number) {
    const option = document.getElementById(input.getAttribute("aria-activedescendant")!)!;
    expect(option.querySelector("small")?.textContent).toBe(suggestions[index].baseUrl);
    const menu = option.parentElement!;
    const top = menu.getBoundingClientRect().top + menu.clientTop;
    expect(option.getBoundingClientRect().top).toBeGreaterThanOrEqual(top);
    expect(option.getBoundingClientRect().bottom).toBeLessThanOrEqual(top + menu.clientHeight);
  }
  await press(firstKey);
  expectVisible(firstKey === "ArrowUp" ? 23 : 0);
  if (firstKey === "ArrowDown") {
    for (let index = 1; index < suggestions.length; index += 1) {
      await press("ArrowDown");
      expectVisible(index);
    }
  }
  const menu = document.querySelector<HTMLElement>(".route-url-suggestions")!;
  await act(async () => {
    menu.scrollTop = 0;
    menu.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  expect(menu.scrollTop).toBe(0);
  await press("ArrowDown");
  expectVisible(0);
  await press("ArrowUp");
  expectVisible(23);
  await press("Escape");
  expect(document.querySelector(".route-url-suggestions")).toBeNull();
  await press("ArrowUp");
  expectVisible(23);
  await press("Enter");
  expect(selected).toHaveBeenCalledExactlyOnceWith(suggestions[23]);
  expect(document.querySelector(".route-url-suggestions")).toBeNull();
});
