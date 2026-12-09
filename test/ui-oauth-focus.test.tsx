// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { OAuthProfilesPanel } from "../src/ui/config/OAuthProfilesPanel.js";

it.each([0, 1])("returns focus to account %s after cancelling profile creation", async index => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetcher = vi.fn(async () => Response.json({ accounts: [0, 1].map(id => ({
    id: `synthetic-${id}`, label: `Fixture ${id}`, status: "connected", provider: "openrouter"
  })) }));
  vi.stubGlobal("fetch", fetcher);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<OAuthProfilesPanel config={null}
      onProfileLocate={() => undefined} onConfigChange={async () => undefined} />));
    // jsdom has no layout or scrolling; keyboard focus itself uses real DOM nodes.
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = () => undefined;
    try {
      const trigger = host.querySelectorAll<HTMLButtonElement>('.oauth-account button[aria-expanded]')[index];
      await act(async () => { trigger.focus(); trigger.click(); });
      const form = host.querySelector<HTMLFormElement>(".oauth-profile-form")!;
      expect(document.activeElement).toBe(form.querySelector("input"));
      const cancel = [...form.querySelectorAll("button")].find(button => button.textContent === "取消")!;
      await act(async () => { cancel.focus(); cancel.click(); });
      expect(host.querySelector(".oauth-profile-form")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      if (original) HTMLElement.prototype.scrollIntoView = original;
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
