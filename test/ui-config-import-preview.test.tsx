// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConfigImportWorkflow } from "../src/ui/config/useConfigImportWorkflow.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("useConfigImportWorkflow preview", () => {
  it("loads the preview after parsing, ignores stale responses and supports retry and clear", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const previews: Array<{ resolve: (response: Response) => void; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      expect(url).toBe("/api/config/import/preview");
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body)) as unknown;
      return new Promise<Response>((resolve) => previews.push({ resolve, body }));
    }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      await chooseFile(input, "a.json", 42);
      expect(container.querySelector("[data-preview-state]")?.textContent).toBe("loading");
      expect(previews).toHaveLength(1);
      expect(previews[0].body).toEqual({ logging: { keep_recent: 42 } });

      await chooseFile(input, "b.json", 99);
      expect(previews).toHaveLength(2);
      expect(container.querySelector("[data-file]")?.textContent).toBe("b.json");

      await act(async () => {
        previews[0].resolve(Response.json({
          changes: [{ path: "logging.keep_recent", label: "旧响应", current: "50", backup: "42" }],
          truncated: false
        }));
      });
      expect(container.querySelector("[data-preview-state]")?.textContent).toBe("loading");
      expect(container.querySelector("[data-diff]")?.textContent).toBe("");

      await act(async () => {
        previews[1].resolve(Response.json({
          changes: [{ path: "logging.keep_recent", label: "日志 · 每页条数", current: "50", backup: "99" }],
          truncated: false
        }));
      });
      expect(container.querySelector("[data-preview-state]")?.textContent).toBe("ready");
      expect(container.querySelector("[data-diff]")?.textContent).toContain("日志 · 每页条数:50->99");

      await chooseFile(input, "c.json", 7);
      await act(async () => {
        previews[2].resolve(Response.json({ error: "invalid imported config" }, { status: 400 }));
      });
      expect(container.querySelector("[data-preview-state]")?.textContent).toBe("error");
      expect(container.querySelector("[data-preview-error]")?.textContent).toBe("invalid imported config");

      await act(async () => container.querySelector<HTMLButtonElement>("[data-retry]")!.click());
      expect(previews).toHaveLength(4);
      await act(async () => {
        previews[3].resolve(Response.json({ changes: [], truncated: false }));
      });
      expect(container.querySelector("[data-preview-state]")?.textContent).toBe("ready");
      expect(container.querySelector("[data-diff]")?.textContent).toBe("empty");

      await act(async () => container.querySelector<HTMLButtonElement>("[data-clear]")!.click());
      expect(container.querySelector("[data-preview-state]")?.textContent).toBe("idle");
      expect(container.querySelector("[data-file]")?.textContent).toBe("none");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

function Harness() {
  const workflow = useConfigImportWorkflow({ onImportConfig: async () => undefined });
  return (
    <>
      <input type="file" onChange={workflow.handleImportFileChange} />
      <button data-clear type="button" onClick={workflow.clearImportCandidate}>clear</button>
      <button data-retry type="button" onClick={workflow.retryImportPreview}>retry</button>
      <output data-file>{workflow.importCandidate?.fileName ?? "none"}</output>
      <output data-preview-state>{workflow.importPreviewState}</output>
      <output data-preview-error>{workflow.importPreviewError ?? ""}</output>
      <output data-diff>
        {workflow.importPreview
          ? workflow.importPreview.changes.length === 0
            ? "empty"
            : workflow.importPreview.changes.map((change) => `${change.label}:${change.current}->${change.backup}`).join("|")
          : ""}
      </output>
    </>
  );
}

async function chooseFile(input: HTMLInputElement, name: string, keepRecent: number) {
  const text = JSON.stringify({ logging: { keep_recent: keepRecent } });
  const file = { name, size: text.length, text: async () => text };
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}
