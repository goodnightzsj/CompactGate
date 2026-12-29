// @vitest-environment jsdom
import { useState } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyForm } from "../src/ui/config/config-form-state.js";
import { ListenAddressPanel } from "../src/ui/config/ListenAddressPanel.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("ListenAddressPanel", () => {
  it("shows saved and active addresses plus the restart boundary", () => {
    const markup = renderToStaticMarkup(
      <ListenAddressPanel
        form={{ ...emptyForm(), listen: "127.0.0.1:7999" }}
        onFormChange={() => undefined}
        savedListen="127.0.0.1:7865"
        currentListen="127.0.0.1:7865"
      />
    );
    expect(markup).toContain("服务监听地址 · 下次启动生效");
    expect(markup).toContain('id="config-listen"');
    expect(markup).toContain('value="127.0.0.1:7999"');
    expect(markup).toContain("已保存：<code>127.0.0.1:7865</code>");
    expect(markup).toContain("当前进程：<code>127.0.0.1:7865</code>");
    expect(markup).toContain("保存后不会重启当前服务");

    const pending = renderToStaticMarkup(
      <ListenAddressPanel
        form={{ ...emptyForm(), listen: "127.0.0.1:7865" }}
        onFormChange={() => undefined}
        savedListen="127.0.0.1:7999"
        currentListen="127.0.0.1:7865"
      />
    );
    expect(pending).toContain("已保存地址与当前进程不同");
  });

  it("updates the draft listen address on input", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      const input = container.querySelector<HTMLInputElement>("#config-listen")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "127.0.0.1:8000");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe("127.0.0.1:8000");
      expect(container.textContent).toContain("保存后不会重启当前服务");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

function Harness() {
  const [form, setForm] = useState(emptyForm);
  return (
    <ListenAddressPanel
      form={form}
      onFormChange={setForm}
      savedListen="127.0.0.1:7865"
      currentListen="127.0.0.1:7865"
    />
  );
}
