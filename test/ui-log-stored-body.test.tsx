// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestLogEntry, StoredLogBodies } from "../src/shared/types.js";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";

function entry(overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: "stored-1",
    time: "2026-12-27T00:00:00.000Z",
    completed_at: "2026-12-27T00:00:01.000Z",
    route: "primary",
    method: "POST",
    path: "/v1/responses",
    endpoint: "/responses",
    request_type: "http",
    reasoning_effort: null,
    request_summary: null,
    incoming_request_body: null,
    upstream_request_body: null,
    upstream_response_body: null,
    client_response_body: null,
    body_status: "present",
    compact_response_normalized: false,
    compact_response_normalize_reason: null,
    compact_response_synthetic_source: null,
    source_model: "synthetic",
    target_model: "synthetic",
    response_model: "synthetic",
    status: 200,
    duration_ms: 12,
    first_token_ms: 3,
    input_tokens: 1,
    output_tokens: 1,
    cached_input_tokens: null,
    cached_output_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
    reasoning_tokens: null,
    additive_cached_input_tokens: false,
    additive_cached_output_tokens: false,
    total_tokens: 2,
    upstream_host: "synthetic.invalid",
    user_agent: null,
    key_name: null,
    error_summary: null,
    capture_path: null,
    capture_status: "none",
    decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

const bodies: StoredLogBodies = {
  request_id: "stored-1",
  body_status: "present",
  incoming_request_body: "{\"input\":\"incoming marker\"}",
  upstream_request_body: "{\"input\":\"upstream marker\"}",
  upstream_response_body: "{\"output\":\"response marker\"}",
  client_response_body: null
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis.navigator, "clipboard");
});

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe("SQLite stored body viewer", () => {
  it("renders nothing when the request has no persisted bodies", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogDetailPanel entry={entry({ body_status: "none" })} onCollapse={() => {}} />));
      expect(container.querySelector(".log-stored-body")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers a copy button for capture payload bodies", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });
    const body = (text: string) => ({ byte_length: text.length, captured_byte_length: text.length, truncated: false, text, base64: "" });
    const fetchMock = vi.fn(async (_input: string, _init?: RequestInit) => ({
      ok: true, status: 200, statusText: "OK",
      json: async () => ({
        request_id: "stored-1",
        incoming_request: { headers: {}, body: body("capture body marker") },
        upstream_request: { headers: {}, body: body("upstream body") },
        upstream_response: { status: 200, headers: {}, body: body("response body") },
        client_response: null
      })
    }));
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogDetailPanel entry={entry({ body_status: "none", capture_status: "present" })} onCollapse={() => {}} />
      ));
      expect(container.querySelector(".log-stored-body")).toBeNull();
      const loadButton = [...container.querySelectorAll("button")].find((button) => button.textContent === "查看抓包")!;
      await act(async () => { loadButton.click(); });
      await flush();
      expect(String(fetchMock.mock.calls[0][0])).toBe("/api/logs/stored-1/capture");
      const copy = container.querySelector<HTMLButtonElement>(".log-capture-copy-body")!;
      expect(copy.getAttribute("aria-label")).toBe("复制正文");
      await act(async () => { copy.click(); await Promise.resolve(); });
      expect(writeText).toHaveBeenCalledWith("capture body marker");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("loads bodies on demand, switches stages, copies text and retries failures", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("URL", URL);
    const createObjectURL = vi.fn(() => "blob:synthetic-body");
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const downloads: Array<{ download: string; href: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ download: this.download, href: this.href });
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 500, statusText: "Server Error", json: async () => ({ error: "stored body read failed" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: "OK", json: async () => bodies });
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogDetailPanel entry={entry()} onCollapse={() => {}} />));
      const viewer = container.querySelector(".log-stored-body")!;
      expect(viewer).not.toBeNull();
      expect(viewer.textContent).toContain("SQLite 正文可用");
      expect(fetchMock).not.toHaveBeenCalled();

      const loadButton = [...viewer.querySelectorAll("button")].find((button) => button.textContent === "查看 SQLite 正文")!;
      await act(async () => { loadButton.click(); });
      await flush();
      expect(String(fetchMock.mock.calls[0][0])).toBe("/api/logs/stored-1/body");
      const alert = viewer.querySelector(".log-capture-empty.is-error");
      expect(alert?.textContent).toContain("stored body read failed");

      const retry = [...viewer.querySelectorAll("button")].find((button) => button.textContent === "重试")!;
      await act(async () => { retry.click(); });
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const tabs = [...viewer.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(tabs.map((tab) => tab.textContent)).toEqual(["入站请求", "上游请求", "上游响应", "客户端响应"]);
      expect(tabs[0].getAttribute("aria-selected")).toBe("true");
      expect(viewer.querySelector(".log-capture-body")?.textContent).toBe('{\n  "input": "incoming marker"\n}');
      expect(viewer.querySelector(".log-body-kind")?.textContent).toBe("JSON");

      const rawToggle = [...viewer.querySelectorAll<HTMLButtonElement>(".log-body-view-toggle button")]
        .find((button) => button.textContent === "原始")!;
      await act(async () => { rawToggle.click(); });
      expect(viewer.querySelector(".log-capture-body")?.textContent).toBe(bodies.incoming_request_body);

      const copy = viewer.querySelector<HTMLButtonElement>(".log-capture-copy-body")!;
      await act(async () => { copy.click(); await Promise.resolve(); });
      expect(writeText).toHaveBeenCalledWith(bodies.incoming_request_body);

      const download = viewer.querySelector<HTMLButtonElement>(".log-capture-download-body")!;
      expect(download.getAttribute("aria-label")).toBe("下载当前阶段 SQLite 正文");
      await act(async () => { download.click(); });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:synthetic-body");
      expect(downloads).toEqual([{ download: "compactgate-body-stored-1-incoming_request.txt", href: "blob:synthetic-body" }]);

      await act(async () => { tabs[2].click(); });
      expect(viewer.querySelector(".log-capture-body")?.textContent).toBe('{\n  "output": "response marker"\n}');

      await act(async () => { tabs[3].click(); });
      expect(viewer.querySelector(".log-capture-body")?.textContent).toBe("（空正文）");
      expect(viewer.querySelector(".log-capture-payload-meta")?.textContent).toContain("未记录");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
