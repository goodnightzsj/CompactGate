// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { CompactCapabilityProbePanel } from "../src/ui/routes/CompactCapabilityProbePanel.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(model?: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<CompactCapabilityProbePanel model={model} />));
  return { container, root };
}

it("sends the entered request model and renders a supported probe result", async () => {
  const fetchMock = vi.fn(async () => Response.json({
    supported: true,
    protocol: "openai_responses",
    upstream_status: 200,
    terminal_event: "response.completed",
    compaction_item_count: 1,
    usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
    failure_reason: null
  }));
  vi.stubGlobal("fetch", fetchMock);
  const { container, root } = await mount("gpt-5-codex");
  try {
    const button = container.querySelector<HTMLButtonElement>(".compact-probe-run")!;
    expect(button.textContent).toBe("探测压缩能力");
    expect(container.querySelector<HTMLInputElement>(".compact-probe-model")!.value).toBe("gpt-5-codex");
    await act(async () => { button.click(); });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/compact/capability-probe");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ model: "gpt-5-codex" });
    expect(container.querySelector(".compact-probe-badge")?.textContent).toBe("支持原生压缩");
    expect(container.querySelector(".compact-probe-badge")?.className).toContain("is-good");
    const metrics = container.querySelector(".compact-probe-metrics")?.textContent ?? "";
    expect(metrics).toContain("OpenAI Responses");
    expect(metrics).toContain("200");
    expect(metrics).toContain("response.completed");
    expect(metrics).toContain("输入 8 · 输出 2 · 总计 10");
    expect(container.querySelector(".compact-probe-failure")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("sends an empty body without a model and shows unsupported details", async () => {
  const fetchMock = vi.fn(async () => Response.json({
    supported: false,
    protocol: "openai_chat",
    upstream_status: 404,
    terminal_event: null,
    compaction_item_count: 0,
    usage: null,
    failure_reason: "compact is unavailable"
  }));
  vi.stubGlobal("fetch", fetchMock);
  const { container, root } = await mount();
  try {
    await act(async () => { container.querySelector<HTMLButtonElement>(".compact-probe-run")!.click(); });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({});
    expect(container.querySelector(".compact-probe-badge")?.textContent).toBe("不支持原生压缩");
    expect(container.querySelector(".compact-probe-badge")?.className).toContain("is-bad");
    expect(container.querySelector(".compact-probe-failure")?.textContent).toBe("compact is unavailable");
    const metrics = container.querySelector(".compact-probe-metrics")?.textContent ?? "";
    expect(metrics).toContain("OpenAI Chat");
    expect(metrics).toContain("404");
    expect(metrics).toContain("Token 用量-");
  } finally {
    await act(async () => root.unmount());
  }
});

it("edits the request model before probing and surfaces request errors", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "compact capability probe requires model or a configured model override." }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({
      supported: true,
      protocol: "openai_responses",
      upstream_status: 200,
      terminal_event: null,
      compaction_item_count: 1,
      usage: null,
      failure_reason: null
    }));
  vi.stubGlobal("fetch", fetchMock);
  const { container, root } = await mount("");
  try {
    const input = container.querySelector<HTMLInputElement>(".compact-probe-model")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " gpt-5-mini ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { container.querySelector<HTMLButtonElement>(".compact-probe-run")!.click(); });
    expect(container.querySelector(".compact-probe-error")?.textContent).toContain("compact capability probe requires model or a configured model override.");
    await act(async () => { container.querySelector<HTMLButtonElement>(".compact-probe-run")!.click(); });
    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ model: "gpt-5-mini" });
    expect(container.querySelector(".compact-probe-error")).toBeNull();
    expect(container.querySelector(".compact-probe-badge")?.textContent).toBe("支持原生压缩");
    expect(container.querySelector(".compact-probe-metrics")?.textContent).toContain("Token 用量-");
  } finally {
    await act(async () => root.unmount());
  }
});
