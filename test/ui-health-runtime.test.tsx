import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { HealthResponse } from "../src/shared/types.js";
import { HealthRuntimeSection } from "../src/ui/health/HealthRuntimeSection.js";
import { HealthDetailGrid } from "../src/ui/health/HealthDetailGrid.js";
import { HealthPage } from "../src/ui/health/HealthPage.js";

function health(overrides: {
  logger?: Partial<HealthResponse["logger"]>;
  capture?: Partial<HealthResponse["capture"]>;
  codex?: Partial<HealthResponse["codex"]>;
  identity?: Partial<HealthResponse["client_identity"]>;
  runtime?: Partial<HealthResponse["runtime"]>;
} = {}): HealthResponse {
  return {
    runtime: {
      pid: 4242,
      node_version: "v22.15.0",
      started_at: "2026-12-29T00:00:00.000Z",
      uptime_ms: 90061000,
      memory: {
        rss_bytes: 180 * 1024 * 1024,
        heap_used_bytes: 64 * 1024 * 1024,
        heap_total_bytes: 96 * 1024 * 1024,
        system_total_bytes: 16 * 1024 * 1024 * 1024,
        system_free_bytes: 6 * 1024 * 1024 * 1024
      },
      cpu: {
        load_average: [1.5, 2.25, 2.5],
        cpu_count: 10,
        user_ms: 1230,
        system_ms: 450
      },
      ...overrides.runtime
    },
    logger: {
      database_path: "/synthetic/compactgate-logs.sqlite",
      database_bytes: 512 * 1024 * 1024,
      database_max_bytes: 1024 * 1024 * 1024,
      persist_error_count: 0,
      last_persist_error: null,
      last_persist_error_at: null,
      ...overrides.logger
    },
    capture: {
      directory: null,
      bytes: null,
      max_bytes: 20 * 1024 * 1024 * 1024,
      ...overrides.capture
    },
    codex: {
      local_client: { name: "codex", raw_version: "0.140.0", base_version: "0.140.0", variant: null, is_fork: false },
      local_source: "local_cli",
      last_checked_at: "2026-12-27T00:00:00.000Z",
      observed_clients: [],
      observed_protocol: "remote_v2",
      observed_at: null,
      protocol_source: "version_baseline",
      confidence: "inferred",
      v2_default_from: "0.140.0",
      ...overrides.codex
    },
    client_identity: {
      enabled: true,
      resolved: {
        codex: { user_agent: "codex_cli_rs/0.140.0", source: "extracted", fell_back: false, remote_version_stale: false },
        claude: { user_agent: null, source: null, fell_back: false, remote_version_stale: false }
      },
      ...overrides.identity
    }
  } as unknown as HealthResponse;
}

it("renders one compact section navigation without repeated runtime eyebrows", () => {
  const markup = renderToStaticMarkup(<HealthPage health={null} error={null} isRefreshing={false} onRefresh={() => undefined} onConfigure={() => undefined} />);
  expect(markup).not.toContain('class="eyebrow">运行时');
  expect(markup).toContain('aria-label="健康页区块导航"');
  for (const label of ["概览", "存储与客户端", "Primary 调度", "Claude 调度", "最近调度事件", "搜索回退", "详情"]) {
    expect(markup).toContain(label);
  }
  expect(markup).toContain('class="health-section-nav-item is-active"');
  expect(markup).toContain('aria-current="location"');
});

it("shows a waiting state before the first health sample", () => {
  const markup = renderToStaticMarkup(<HealthRuntimeSection health={null} />);
  expect(markup).toContain("存储与客户端");
  expect(markup).toContain("等待健康采样");
});

it("renders log persistence, Codex client and client identity details", () => {
  const markup = renderToStaticMarkup(<HealthRuntimeSection health={health()} />);
  expect(markup).toContain("日志库持久化");
  expect(markup).toContain("正常");
  expect(markup).toContain("/synthetic/compactgate-logs.sqlite");
  expect(markup).toContain("Codex 客户端");
  expect(markup).toContain("codex 0.140.0");
  expect(markup).toContain("Remote V2");
  expect(markup).toContain("版本基线推断");
  expect(markup).toContain("客户端身份");
  expect(markup).toContain("已启用");
  expect(markup).toContain("codex_cli_rs/0.140.0");
  expect(markup).toContain("本机提取");
  expect(markup).toContain("未解析");
  expect(markup).toContain("服务进程");
  expect(markup).toContain("PID 4242");
  expect(markup).toContain("v22.15.0");
  expect(markup).toContain("1 天 1 小时 1 分 1 秒");
});

it("shows process and system memory usage in the service process card", () => {
  const markup = renderToStaticMarkup(<HealthRuntimeSection health={health()} />);
  expect(markup).toContain("常驻内存 (RSS)");
  expect(markup).toContain("180 MiB");
  expect(markup).toContain("堆内存");
  expect(markup).toContain("64.0 MiB / 96.0 MiB · 67%");
  expect(markup).toContain('aria-label="堆内存"');
  expect(markup).toContain('aria-valuenow="67"');
  expect(markup).toContain("系统内存");
  expect(markup).toContain("10.0 GiB / 16.0 GiB · 63%");
  expect(markup).toContain('aria-label="系统内存"');
  expect(markup).toContain('aria-valuenow="63"');
  expect(markup).toContain("系统负载");
  expect(markup).toContain("1.50 / 2.25 / 2.50 · 10 核");
  expect(markup).toContain("进程 CPU 时间");
  expect(markup).toContain("用户 1.23s · 系统 450ms");
});

it("shows SQLite and capture storage usage against configured limits", () => {
  const markup = renderToStaticMarkup(<HealthRuntimeSection health={health({
    logger: { database_bytes: 900 * 1024 * 1024, database_max_bytes: 1024 * 1024 * 1024 },
    capture: { directory: "/synthetic/captures", bytes: 2 * 1024 * 1024 * 1024, max_bytes: 20 * 1024 * 1024 * 1024 }
  })} />);
  expect(markup).toContain("数据库占用");
  expect(markup).toContain("900 MiB / 1.00 GiB · 88%");
  expect(markup).toContain("抓包目录");
  expect(markup).toContain("/synthetic/captures");
  expect(markup).toContain("抓包占用");
  expect(markup).toContain("2.00 GiB / 20.0 GiB · 10%");
  expect(markup).toContain('aria-label="数据库占用"');
  expect(markup).toContain('aria-label="抓包占用"');
  expect(markup).toContain('aria-valuenow="88"');
  expect(markup).toContain("storage-usage-meter is-warn");

  const pending = renderToStaticMarkup(<HealthRuntimeSection health={health({
    capture: { directory: "/synthetic/captures", bytes: null, max_bytes: 2048 }
  })} />);
  expect(pending).toContain("统计中…");
  expect(pending).not.toContain('aria-label="抓包占用"');
});

it("offers copy and download actions for the raw health JSON", () => {
  const markup = renderToStaticMarkup(<HealthDetailGrid health={health()} failedRoutes={0} attentionRoutes={0} />);
  expect(markup).toContain("复制健康 JSON");
  expect(markup).toContain("复制 JSON");
  expect(markup).toContain("下载 JSON");
  expect(markup).toContain("health-json-toolbar");
});

it("surfaces persistence failures with their timestamp", () => {
  const markup = renderToStaticMarkup(<HealthRuntimeSection health={health({
    logger: {
      persist_error_count: 2,
      last_persist_error: "database is locked",
      last_persist_error_at: "2026-12-27T00:00:05.000Z"
    },
    codex: { observed_protocol: "mixed", protocol_source: "request", confidence: "observed", observed_at: "2026-12-27T00:00:06.000Z" }
  })} />);
  expect(markup).toContain("2 次写入失败");
  expect(markup).toContain("database is locked");
  expect(markup).toContain("混合协议");
  expect(markup).toContain("实际观测");
  expect(markup).toContain("来自真实请求");
});
