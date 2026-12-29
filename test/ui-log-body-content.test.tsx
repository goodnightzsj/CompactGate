// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogBodyContent } from "../src/ui/logs/LogBodyContent.js";

afterEach(() => {
  document.body.replaceChildren();
});

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    container,
    render: (next: string | null) => act(async () => root.render(<LogBodyContent text={next} />)),
    close: () => act(async () => root.unmount())
  };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === text)!;
}

describe("LogBodyContent", () => {
  it("formats JSON by default, toggles to raw and highlights search matches", async () => {
    const raw = '{"model":"gpt-test","nested":{"model":"gpt-test"},"big":12345678901234567890}';
    const view = mount();
    try {
      await view.render(raw);
      const body = view.container.querySelector(".log-capture-body")!;
      expect(body.textContent).toBe([
        "{",
        '  "model": "gpt-test",',
        '  "nested": {',
        '    "model": "gpt-test"',
        "  },",
        '  "big": 12345678901234567890',
        "}"
      ].join("\n"));
      expect(view.container.querySelector(".log-body-kind")?.textContent).toBe("JSON");
      expect(buttonByText(view.container, "格式化").getAttribute("aria-pressed")).toBe("true");

      const search = view.container.querySelector<HTMLInputElement>('input[aria-label="查找正文"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(search, "model");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(view.container.querySelectorAll("mark.log-body-match")).toHaveLength(2);
      expect(view.container.querySelector(".log-body-match-count")?.textContent).toBe("1 / 2 处");
      expect(view.container.querySelector("mark.log-body-match.is-current")?.textContent).toBe("model");

      await act(async () => view.container.querySelector<HTMLButtonElement>('button[aria-label="下一个匹配"]')!.click());
      expect(view.container.querySelector(".log-body-match-count")?.textContent).toBe("2 / 2 处");
      expect(view.container.querySelector("mark.log-body-match.is-current")?.getAttribute("data-match-index")).toBe("1");

      await act(async () => {
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(view.container.querySelector(".log-body-match-count")?.textContent).toBe("1 / 2 处");
      await act(async () => {
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
      });
      expect(view.container.querySelector(".log-body-match-count")?.textContent).toBe("2 / 2 处");

      await act(async () => buttonByText(view.container, "原始").click());
      expect(view.container.querySelector(".log-capture-body")?.textContent).toBe(raw);
      expect(view.container.querySelectorAll("mark.log-body-match")).toHaveLength(2);
      expect(view.container.querySelector(".log-body-match-count")?.textContent).toBe("1 / 2 处");
    } finally {
      await view.close();
    }
  });

  it("renders SSE bodies as event cards and keeps raw view available", async () => {
    const raw = [
      "event: response.output_text.delta",
      'data: {"delta":"hello"}',
      "",
      "event: response.completed",
      'data: {"ok":true}',
      "",
      "data: [DONE]",
      ""
    ].join("\n");
    const view = mount();
    try {
      await view.render(raw);
      expect(view.container.querySelector(".log-body-kind")?.textContent).toBe("SSE · 3 事件");
      const cards = [...view.container.querySelectorAll(".log-capture-event")];
      expect(cards).toHaveLength(3);
      expect(cards[0].querySelector(".log-capture-event-name")?.textContent).toBe("response.output_text.delta");
      expect(cards[0].querySelector(".log-capture-event-data")?.textContent).toBe('{\n  "delta": "hello"\n}');
      expect(cards[2].querySelector(".log-capture-event-name")?.textContent).toBe("message");
      expect(cards[2].querySelector(".log-capture-event-data")?.textContent).toBe("[DONE]");

      await act(async () => buttonByText(view.container, "原始").click());
      expect(view.container.querySelector(".log-capture-body")?.textContent).toBe(raw);
      expect(view.container.querySelector(".log-capture-events")).toBeNull();
    } finally {
      await view.close();
    }
  });

  it("navigates matches across SSE event cards", async () => {
    const raw = [
      "event: response.output_text.delta",
      'data: {"delta":"hello","seq":1}',
      "",
      "event: response.output_text.delta",
      'data: {"delta":"hello","seq":2}',
      ""
    ].join("\n");
    const view = mount();
    try {
      await view.render(raw);
      const search = view.container.querySelector<HTMLInputElement>('input[aria-label="查找正文"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(search, "hello");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(view.container.querySelector(".log-body-match-count")?.textContent).toBe("1 / 2 处");
      expect(view.container.querySelectorAll(".log-capture-event")[0].querySelector("mark.is-current")).not.toBeNull();
      await act(async () => view.container.querySelector<HTMLButtonElement>('button[aria-label="下一个匹配"]')!.click());
      expect(view.container.querySelector(".log-body-match-count")?.textContent).toBe("2 / 2 处");
      expect(view.container.querySelectorAll(".log-capture-event")[1].querySelector("mark.is-current")).not.toBeNull();
      expect(view.container.querySelectorAll(".log-capture-event")[0].querySelector("mark.is-current")).toBeNull();
    } finally {
      await view.close();
    }
  });

  it("keeps plain text and empty bodies simple", async () => {
    const view = mount();
    try {
      await view.render("plain body");
      expect(view.container.querySelector(".log-body-kind")?.textContent).toBe("文本");
      expect(view.container.querySelector(".log-body-view-toggle")).toBeNull();
      expect(view.container.querySelector(".log-capture-body")?.textContent).toBe("plain body");
      await view.render(null);
      expect(view.container.querySelector(".log-capture-body")?.textContent).toBe("（空正文）");
      expect(view.container.querySelector(".log-body-controls")).toBeNull();
    } finally {
      await view.close();
    }
  });
});
