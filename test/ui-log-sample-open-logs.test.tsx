// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestLogEntry, WebSearchRecoveryReason } from "../src/shared/types.js";
import { LogSamplesPage } from "../src/ui/logs/LogSamplesPage.js";
import { LogSampleGroups } from "../src/ui/logs/LogSampleGroups.js";
import { ALL_HOSTS_FILTER } from "../src/ui/logs/log-utils.js";

function log(id: string, overrides: Partial<RequestLogEntry> = {}): RequestLogEntry {
  return {
    request_id: id, sequence: 1, time: "2026-12-27T00:00:00Z", completed_at: "2026-12-27T00:00:01Z",
    route: "primary", method: "POST", path: "/v1/responses", endpoint: "/responses", request_type: "http",
    reasoning_effort: null, request_summary: null, incoming_request_body: null, upstream_request_body: null,
    upstream_response_body: null, client_response_body: null, body_status: "none", compact_response_normalized: false,
    compact_response_normalize_reason: null, compact_response_synthetic_source: null, source_model: "gpt-a",
    target_model: "gpt-a", response_model: "gpt-a", status: 200, duration_ms: 10, first_token_ms: 5,
    input_tokens: 1, output_tokens: 1, cached_input_tokens: null, cached_output_tokens: null,
    cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null,
    additive_cached_input_tokens: false, additive_cached_output_tokens: false, total_tokens: 2,
    upstream_host: "upstream.example", user_agent: null, key_name: null, error_summary: null,
    capture_path: null, capture_status: "none", decision_trace: null,
    ...overrides
  } as RequestLogEntry;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("sample group open in logs", () => {
  it("opens the logs page filter for a group's host, route and model", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenGroupInLogs = vi.fn();
    const logs = [log("a"), log("b", { status: 502 }), log("c", { route: "claude", target_model: "claude-x" })];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          onOpenGroupInLogs={onOpenGroupInLogs}
        />
      ));
      const buttons = [...container.querySelectorAll<HTMLButtonElement>(".log-sample-open-logs")];
      expect(buttons).toHaveLength(2);
      expect(buttons[0].getAttribute("aria-label")).toBe("在日志中查看 upstream.example gpt-a · 未记录档案");
      expect(container.textContent).toContain("平均耗时");
      expect(container.textContent).toContain("10ms");
      expect(container.textContent).toContain("普通 · 未记录档案");
      expect(container.querySelector(".log-sample-export-csv")?.textContent).toBe("导出分组 CSV");
      await act(async () => { buttons[0].click(); });
      expect(onOpenGroupInLogs).toHaveBeenCalledWith({ kind: "identity", host: "upstream.example", model: "gpt-a", route: "primary", profile_id: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("groups samples by routing profile and opens logs filtered to that profile", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenGroupInLogs = vi.fn();
    const logs = [
      log("a", { profile_id: "codex-a", profile_name: "Codex A" }),
      log("b", { profile_id: "codex-b", profile_name: "Codex B" }),
      log("c", { profile_id: null, profile_name: null }),
      log("d", { profile_id: "codex-a", profile_name: "Codex A" })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          profileOptions={[
            { value: "codex-a", label: "Codex A", meta: "Codex" },
            { value: "codex-b", label: "Codex B", meta: "Codex" }
          ]}
          onOpenGroupInLogs={onOpenGroupInLogs}
        />
      ));
      const items = [...container.querySelectorAll(".log-sample-list li")];
      expect(items).toHaveLength(3);
      expect(items.map((item) => item.querySelector(".log-sample-source small")?.textContent)).toEqual([
        "普通 · Codex A · Codex",
        "普通 · Codex B · Codex",
        "普通 · 未记录档案"
      ]);
      const search = container.querySelector<HTMLInputElement>(".log-sample-toolbar input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "codex b");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const visible = [...container.querySelectorAll(".log-sample-list li")];
      expect(visible).toHaveLength(1);
      expect(visible[0].querySelector(".log-sample-source small")?.textContent).toBe("普通 · Codex B · Codex");
      const open = visible[0].querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      expect(open.getAttribute("aria-label")).toBe("在日志中查看 upstream.example gpt-a · Codex B · Codex");
      await act(async () => { open.click(); });
      expect(onOpenGroupInLogs).toHaveBeenCalledWith({ kind: "identity", host: "upstream.example", model: "gpt-a", route: "primary", profile_id: "codex-b" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("regroups samples by endpoint, status code and outcome with matching drilldown targets", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenGroupInLogs = vi.fn();
    const logs = [
      log("a", { endpoint: "/responses", status: 200, stream_outcome: "success" }),
      log("b", { endpoint: "/responses", status: 502, stream_outcome: "timeout" }),
      log("c", { endpoint: "/messages", status: 200, stream_outcome: "timeout" }),
      log("d", { endpoint: "/messages", status: 200, stream_outcome: null })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          onOpenGroupInLogs={onOpenGroupInLogs}
        />
      ));
      const dimension = container.querySelector<HTMLSelectElement>(".log-sample-dimension")!;
      expect([...dimension.options].map((option) => option.textContent)).toEqual([
        "上游 · 凭据 · 通道 · 模型 · 档案", "模型", "档案", "凭据", "端点", "状态码", "结果分类", "错误摘要", "Claude 场景", "搜索回退"
      ]);
      const choose = async (value: string) => {
        await act(async () => {
          dimension.value = value;
          dimension.dispatchEvent(new Event("change", { bubbles: true }));
        });
      };
      const item = (primary: string) => [...container.querySelectorAll(".log-sample-list li")]
        .find((element) => element.querySelector(".log-sample-identity strong")?.textContent === primary)!;

      await choose("endpoint");
      expect(container.querySelectorAll(".log-sample-list li")).toHaveLength(2);
      expect(item("/responses").querySelector(".log-sample-identity span")?.textContent).toBe("端点");
      expect(item("/responses").querySelector(".log-sample-source")?.textContent).toContain("按端点聚合");
      const endpointButton = item("/responses").querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      expect(endpointButton.getAttribute("aria-label")).toBe("在日志中查看 端点 /responses");
      await act(async () => endpointButton.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "endpoint", endpoint: "/responses" });

      await choose("statusCode");
      expect(container.querySelectorAll(".log-sample-list li")).toHaveLength(2);
      expect(item("200").querySelector(".log-sample-identity span")?.textContent).toBe("状态码");
      const statusButton = item("502").querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      expect(statusButton.getAttribute("aria-label")).toBe("在日志中查看 状态码 502");
      await act(async () => statusButton.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "statusCode", statusCode: 502 });

      await choose("outcome");
      expect(container.querySelectorAll(".log-sample-list li")).toHaveLength(3);
      const timeoutButton = item("超时").querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      expect(timeoutButton.getAttribute("aria-label")).toBe("在日志中查看 结果 超时");
      await act(async () => timeoutButton.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "outcome", outcome: "timeout" });
      const unknownButton = item("未记录结果").querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      await act(async () => unknownButton.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "outcome", outcome: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("remembers grouping dimension and sort order across remounts", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const logs = [
      log("a", { endpoint: "/responses", status: 200 }),
      log("b", { endpoint: "/responses", status: 502 })
    ];
    const renderPage = async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
        />
      ));
      return { container, root };
    };
    const first = await renderPage();
    const dimension = first.container.querySelector<HTMLSelectElement>(".log-sample-dimension")!;
    const order = first.container.querySelectorAll<HTMLSelectElement>(".log-sample-toolbar select")[0];
    await act(async () => {
      dimension.value = "endpoint";
      dimension.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      order.value = "failures";
      order.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => first.root.unmount());
    const second = await renderPage();
    try {
      expect(second.container.querySelector<HTMLSelectElement>(".log-sample-dimension")!.value).toBe("endpoint");
      expect(second.container.querySelectorAll<HTMLSelectElement>(".log-sample-toolbar select")[0].value).toBe("failures");
    } finally {
      await act(async () => second.root.unmount());
    }
  });

  it("hides the action when no handler is provided", async () => {    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogSampleGroups logs={[log("a")]} stale={false} />));
      expect(container.querySelector(".log-sample-open-logs")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows per-group first-token and post-first-token averages and sorts by latency", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const logs = [
      log("a", { target_model: "gpt-a", duration_ms: 500, first_token_ms: 20 }),
      log("b", { target_model: "gpt-b", duration_ms: 300, first_token_ms: 150 }),
      log("c", { target_model: "gpt-c", duration_ms: 100, first_token_ms: null })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogSampleGroups logs={logs} stale={false} />));
      const order = () => [...container.querySelectorAll(".log-sample-list li .log-sample-identity span")]
        .map((element) => element.textContent);
      const metrics = (index: number) => [...container.querySelectorAll(".log-sample-list li")[index]
        .querySelectorAll(".log-sample-metrics dd")].map((element) => element.textContent);
      expect(container.textContent).toContain("平均首响应");
      expect(container.textContent).toContain("平均首响应后");
      expect(container.textContent).toContain("平均生成速度");
      expect(order()).toEqual(["gpt-a", "gpt-b", "gpt-c"]);
      expect(metrics(0)).toEqual(["1", "0", "100.0%", "500ms", "20ms", "480ms", "-"]);
      expect(metrics(2)).toEqual(["1", "0", "100.0%", "100ms", "-", "-", "-"]);

      const select = container.querySelector<HTMLSelectElement>(".log-sample-toolbar select")!;
      const choose = async (value: string) => {
        await act(async () => {
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
      };

      await choose("firstToken");
      expect(order()).toEqual(["gpt-b", "gpt-a", "gpt-c"]);
      await choose("postFirstToken");
      expect(order()).toEqual(["gpt-a", "gpt-b", "gpt-c"]);
      await choose("duration");
      expect(order()).toEqual(["gpt-a", "gpt-b", "gpt-c"]);
      await choose("calls");
      expect(order()).toEqual(["gpt-a", "gpt-b", "gpt-c"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens a specific recent request from the sample group outcome pattern", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenRequestInLogs = vi.fn();
    const logs = [
      log("newer", { status: 502, duration_ms: 34, time: "2026-12-27T00:02:00Z" }),
      log("older", { status: 200, duration_ms: 12, time: "2026-12-27T00:01:00Z" })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          onOpenRequestInLogs={onOpenRequestInLogs}
        />
      ));
      const pattern = container.querySelector(".log-recent-pattern.is-interactive")!;
      expect(pattern).not.toBeNull();
      expect(pattern.getAttribute("role")).toBe("group");
      expect(pattern.getAttribute("aria-label")).toBe("最近 2 次，从旧到新：成功、失败");
      const buttons = [...pattern.querySelectorAll<HTMLButtonElement>("button.log-recent-open")];
      expect(buttons).toHaveLength(2);
      expect(buttons[0].getAttribute("aria-label")).toContain("打开请求 older（成功");
      expect(buttons[0].getAttribute("aria-label")).toContain("200 · 12ms");
      expect(buttons[1].getAttribute("aria-label")).toContain("打开请求 newer（失败");
      expect(buttons[1].getAttribute("aria-label")).toContain("502 · 34ms");
      await act(async () => { buttons[0].click(); });
      expect(onOpenRequestInLogs).toHaveBeenLastCalledWith("older");
      await act(async () => { buttons[1].click(); });
      expect(onOpenRequestInLogs).toHaveBeenLastCalledWith("newer");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows per-group average generation speed and sorts slowest generation first", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const logs = [
      log("a1", { target_model: "gpt-a", generation_sample: { first_output_ms: 50, duration_ms: 500, output_tokens: 100 } }),
      log("a2", { target_model: "gpt-a", generation_sample: null }),
      log("b1", { target_model: "gpt-b", generation_sample: { first_output_ms: 50, duration_ms: 1000, output_tokens: 30 } }),
      log("c1", { target_model: "gpt-c", generation_sample: null }),
      // Below MIN_GENERATION_DURATION_MS: kept as a sample but not a valid rate.
      log("d1", { target_model: "gpt-b", generation_sample: { first_output_ms: 10, duration_ms: 50, output_tokens: 100 } })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LogSampleGroups logs={logs} stale={false} />));
      const order = () => [...container.querySelectorAll(".log-sample-list li .log-sample-identity span")]
        .map((element) => element.textContent);
      const metrics = (index: number) => [...container.querySelectorAll(".log-sample-list li")[index]
        .querySelectorAll(".log-sample-metrics dd")].map((element) => element.textContent);
      expect(order()).toEqual(["gpt-a", "gpt-b", "gpt-c"]);
      expect(metrics(0)[6]).toBe("200.0 tok/s");
      expect(metrics(1)[6]).toBe("30.0 tok/s");
      expect(metrics(2)[6]).toBe("-");

      const select = container.querySelector<HTMLSelectElement>(".log-sample-toolbar select")!;
      await act(async () => {
        select.value = "generation";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect([...select.options].map((option) => option.textContent)).toContain("平均生成速度最低");
      expect(order()).toEqual(["gpt-b", "gpt-a", "gpt-c"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("groups samples by model, profile and credential with matching drilldown targets", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenGroupInLogs = vi.fn();
    const logs = [
      log("a", { source_model: "src-a", target_model: "gpt-a", key_name: "key-1", profile_id: "codex-a", profile_name: "Codex A" }),
      log("b", { source_model: "src-b", target_model: "gpt-b", key_name: null, profile_id: null, profile_name: null }),
      log("c", { source_model: null, target_model: null, key_name: "key-1", profile_id: "codex-a", profile_name: "Codex A" })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          profileOptions={[{ value: "codex-a", label: "Codex A", meta: "Codex" }]}
          onOpenGroupInLogs={onOpenGroupInLogs}
        />
      ));
      const dimension = container.querySelector<HTMLSelectElement>(".log-sample-dimension")!;
      const choose = async (value: string) => {
        await act(async () => {
          dimension.value = value;
          dimension.dispatchEvent(new Event("change", { bubbles: true }));
        });
      };
      const items = () => [...container.querySelectorAll(".log-sample-list li")];
      const item = (primary: string) => items().find((element) => element.querySelector(".log-sample-identity strong")?.textContent === primary)!;

      await choose("model");
      expect(items()).toHaveLength(3);
      expect(item("gpt-a").querySelector(".log-sample-identity span")?.textContent).toBe("模型");
      expect(item("gpt-a").querySelector(".log-sample-source")?.textContent).toContain("按模型聚合");
      expect(item("gpt-a").querySelector<HTMLButtonElement>(".log-sample-open-logs")!.getAttribute("aria-label")).toBe("在日志中查看 模型 gpt-a");
      await act(async () => item("gpt-a").querySelector<HTMLButtonElement>(".log-sample-open-logs")!.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "model", model: "gpt-a" });
      expect(item("未知模型").querySelector(".log-sample-open-logs")).toBeNull();

      await choose("profile");
      expect(items()).toHaveLength(2);
      expect(item("Codex A · Codex").querySelector(".log-sample-identity span")?.textContent).toBe("档案");
      expect(item("Codex A · Codex").querySelector(".log-sample-source")?.textContent).toContain("按档案聚合");
      expect(item("未记录档案").querySelector(".log-sample-identity span")?.textContent).toBe("档案");
      await act(async () => item("Codex A · Codex").querySelector<HTMLButtonElement>(".log-sample-open-logs")!.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "profile", profile_id: "codex-a" });
      await act(async () => item("未记录档案").querySelector<HTMLButtonElement>(".log-sample-open-logs")!.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "profile", profile_id: null });

      await choose("credential");
      expect(items()).toHaveLength(2);
      expect(item("key-1").querySelector(".log-sample-identity span")?.textContent).toBe("凭据");
      expect(item("key-1").querySelector(".log-sample-source")?.textContent).toContain("按凭据标签聚合");
      await act(async () => item("key-1").querySelector<HTMLButtonElement>(".log-sample-open-logs")!.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "credential", credential: "key-1" });
      await act(async () => item("未标注凭据").querySelector<HTMLButtonElement>(".log-sample-open-logs")!.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "credential", credential: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("groups samples by trimmed error summary and opens logs filtered to that summary", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenGroupInLogs = vi.fn();
    const logs = [
      log("a", { status: 502, error_summary: "upstream 502: bad gateway" }),
      log("b", { status: 502, error_summary: " upstream 502: bad gateway " }),
      log("c", { status: 504, error_summary: "upstream timeout" }),
      log("d", { status: 200, error_summary: null })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          onOpenGroupInLogs={onOpenGroupInLogs}
        />
      ));
      const dimension = container.querySelector<HTMLSelectElement>(".log-sample-dimension")!;
      await act(async () => {
        dimension.value = "errorSummary";
        dimension.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const items = [...container.querySelectorAll(".log-sample-list li")];
      expect(items).toHaveLength(3);
      const [top] = items;
      expect(top.querySelector(".log-sample-identity strong")?.textContent).toBe("upstream 502: bad gateway");
      expect(top.querySelector(".log-sample-identity span")?.textContent).toBe("错误摘要");
      expect(top.querySelector(".log-sample-source")?.textContent).toContain("按错误摘要聚合");
      expect(top.querySelector(".log-sample-metrics dd")?.textContent).toBe("2");
      const open = top.querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      expect(open.getAttribute("aria-label")).toBe("在日志中查看 错误摘要 upstream 502: bad gateway");
      await act(async () => open.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "errorSummary", errorSummary: "upstream 502: bad gateway" });
      const none = items.find((element) => element.querySelector(".log-sample-identity strong")?.textContent === "无错误摘要")!;
      expect(none.querySelector(".log-sample-open-logs")).toBeNull();
      expect(container.querySelector(".log-sample-note")?.textContent).toContain("按错误摘要分组（含无错误摘要）");
      expect(container.querySelector<HTMLInputElement>(".log-sample-toolbar input")?.placeholder).toBe("错误摘要");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("groups samples by Claude scene and search recovery reason with matching drilldowns", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onOpenGroupInLogs = vi.fn();
    const recovery = (reason: "native_error" | "unsupported" | "unknown", outcome: "success" | "failed") => ({
      reason: reason as WebSearchRecoveryReason, native_status: 500, providers: ["mysearch"] as Array<"mysearch" | "tavily">,
      searches: 1, model_rounds: 1, outcome
    });
    const logs = [
      log("a", { route: "claude", claude_scene: "default", web_search_recovery: recovery("native_error", "success") }),
      log("b", { route: "claude", claude_scene: "default", web_search_recovery: recovery("native_error", "failed") }),
      log("c", { route: "claude", claude_scene: "web_search", web_search_recovery: recovery("unsupported", "success") }),
      log("d", { route: "primary", claude_scene: null, web_search_recovery: null }),
      // Unknown reasons are malformed records the server filter would reject, so they group as unrecorded.
      log("e", { route: "claude", claude_scene: "thinking", web_search_recovery: recovery("unknown", "success") })
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          onOpenGroupInLogs={onOpenGroupInLogs}
        />
      ));
      const dimension = container.querySelector<HTMLSelectElement>(".log-sample-dimension")!;
      const choose = async (value: string) => {
        await act(async () => {
          dimension.value = value;
          dimension.dispatchEvent(new Event("change", { bubbles: true }));
        });
      };
      const items = () => [...container.querySelectorAll(".log-sample-list li")];
      const item = (primary: string) => items().find((element) => element.querySelector(".log-sample-identity strong")?.textContent === primary)!;

      await choose("scene");
      expect(items()).toHaveLength(4);
      expect(item("默认对话").querySelector(".log-sample-identity span")?.textContent).toBe("Claude 场景");
      expect(item("默认对话").querySelector(".log-sample-source")?.textContent).toContain("按 Claude 场景聚合");
      expect(item("默认对话").querySelector(".log-sample-metrics dd")?.textContent).toBe("2");
      const defaultButton = item("默认对话").querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      expect(defaultButton.getAttribute("aria-label")).toBe("在日志中查看 Claude 场景 默认对话");
      await act(async () => defaultButton.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "scene", scene: "default" });
      expect(item("思考").querySelector<HTMLButtonElement>(".log-sample-open-logs")!.getAttribute("aria-label"))
        .toBe("在日志中查看 Claude 场景 思考");
      expect(item("未记录场景").querySelector(".log-sample-open-logs")).toBeNull();
      expect(container.querySelector(".log-sample-note")?.textContent).toContain("按 Claude 场景分组（含未记录场景）");
      expect(container.querySelector<HTMLInputElement>(".log-sample-toolbar input")?.placeholder).toBe("Claude 场景");

      await choose("searchRecovery");
      expect(items()).toHaveLength(3);
      expect(item("原生失败").querySelector(".log-sample-identity span")?.textContent).toBe("搜索回退");
      expect(item("原生失败").querySelector(".log-sample-source")?.textContent).toContain("按搜索回退原因聚合");
      const nativeButton = item("原生失败").querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      expect(nativeButton.getAttribute("aria-label")).toBe("在日志中查看 搜索回退 原生失败");
      await act(async () => nativeButton.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "searchRecovery", searchRecovery: "native_error" });
      const unsupportedButton = item("原生不支持").querySelector<HTMLButtonElement>(".log-sample-open-logs")!;
      await act(async () => unsupportedButton.click());
      expect(onOpenGroupInLogs).toHaveBeenLastCalledWith({ kind: "searchRecovery", searchRecovery: "unsupported" });
      const unrecorded = item("未记录搜索回退");
      expect(unrecorded.querySelector(".log-sample-metrics dd")?.textContent).toBe("2");
      expect(unrecorded.querySelector(".log-sample-open-logs")).toBeNull();
      expect(container.querySelector(".log-sample-note")?.textContent).toContain("按搜索回退触发原因分组（含未记录搜索回退）");
      expect(container.querySelector<HTMLInputElement>(".log-sample-toolbar input")?.placeholder).toBe("搜索回退");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the response model filter in the scope and copies the current samples link", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", { value: { writeText }, configurable: true });
    window.history.replaceState(null, "", "/#samples?response_model=gpt-b&q=slow");
    const logs = [log("a", { response_model: "gpt-b" })];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter="slow"
          responseModelFilter="gpt-b"
        />
      ));
      expect(container.querySelector(".log-sample-scope")?.textContent).toContain("响应模型：gpt-b");
      expect(container.querySelector(".log-sample-scope")?.textContent).toContain("搜索：slow");
      const copy = container.querySelector<HTMLButtonElement>("button.log-samples-copy-filter-link")!;
      expect(copy.getAttribute("aria-label")).toBe("复制当前筛选链接");
      expect(copy.textContent).toBe("复制筛选链接");
      await act(async () => {
        copy.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/#samples?response_model=gpt-b&q=slow`);
      expect(copy.textContent).toContain("已复制");

      await act(async () => root.render(
        <LogSamplesPage
          logs={logs} totalLogCount={logs.length} hasMoreLogs={false}
          isLoadingLogs={false} isLoadingMoreLogs={false} hasStaleLogs={false} error={null}
          onRetryLogs={() => {}} onLoadMore={() => {}} onBack={() => {}}
          drilldown={undefined} routeFilter="all" statusFilter="all" hostFilter={ALL_HOSTS_FILTER} searchFilter=""
          responseModelFilter={null}
        />
      ));
      expect(container.querySelector(".log-sample-scope")?.textContent).toContain("响应模型：未识别模型");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
