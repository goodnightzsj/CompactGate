import type {
  ClaudeModelMapRole,
  ClaudeScene,
  ConfigBackupDiffEntry,
  PublicCompactConfig,
  PublicConfig,
  PublicConfigProfile,
  PublicUpstreamConfig
} from "../shared/types.js";
import { CLAUDE_SCENE_LABELS } from "../shared/claude-scheduling.js";
import { modelAccessSummary } from "../shared/model-access.js";

const MAX_DIFF_ENTRIES = 200;
const CLAUDE_MODEL_ROLES: readonly ClaudeModelMapRole[] = [
  "default",
  "opus",
  "sonnet",
  "haiku",
  "reasoning",
  "subagent"
];
const CLAUDE_MODEL_ROLE_LABELS: Record<ClaudeModelMapRole, string> = {
  default: "默认",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
  reasoning: "推理",
  subagent: "子代理"
};

type FlatEntry = { label: string; value: string };
type RouteLike = PublicUpstreamConfig | PublicCompactConfig;

export interface PublicConfigDiff {
  changes: ConfigBackupDiffEntry[];
  truncated: boolean;
}

/**
 * Compare the public (secret-free) views of the current saved config and a
 * backup. Labels are user-facing Chinese; paths are stable identifiers used by
 * tests and future consumers. Values never contain secrets: public config only
 * exposes tails, labels and booleans for credentials.
 */
export function diffPublicConfigs(current: PublicConfig, backup: PublicConfig): PublicConfigDiff {
  const before = flattenPublicConfig(current);
  const after = flattenPublicConfig(backup);
  const changes: ConfigBackupDiffEntry[] = [];
  for (const [path, entry] of before) {
    const other = after.get(path);
    if (!other) {
      changes.push({ path, label: entry.label, current: entry.value, backup: "（备份中不存在）" });
    } else if (other.value !== entry.value) {
      changes.push({ path, label: entry.label, current: entry.value, backup: other.value });
    }
  }
  for (const [path, entry] of after) {
    if (!before.has(path)) {
      changes.push({ path, label: entry.label, current: "（当前配置不存在）", backup: entry.value });
    }
  }
  return {
    changes: changes.slice(0, MAX_DIFF_ENTRIES),
    truncated: changes.length > MAX_DIFF_ENTRIES
  };
}

function flattenPublicConfig(config: PublicConfig): Map<string, FlatEntry> {
  const entries = new Map<string, FlatEntry>();
  const set = (path: string, label: string, value: string) => {
    entries.set(path, { label, value });
  };

  set("listen", "监听地址", text(config.listen));
  set("timeouts.primary_ms", "超时 · Codex 主路由 (ms)", String(config.timeouts.primary_ms));
  set("timeouts.compact_ms", "超时 · Codex 压缩路由 (ms)", String(config.timeouts.compact_ms));
  set("timeouts.claude_ms", "超时 · Claude 路由 (ms)", String(config.timeouts.claude_ms));

  addRouteEntries(entries, "primary", "Codex 主路由", config.primary, [
    ["model_override", "主模型覆盖", text(config.primary.model_override)],
    ["reasoning_effort", "推理强度", text(config.primary.reasoning_effort)],
    ["state_domain_id", "状态域 ID", text(config.primary.state_domain_id)],
    ["key_strategy", "密钥使用策略", config.primary.key_strategy],
    ["rotation_opt_out", "退出自动轮换", yesNo(config.primary.rotation_opt_out)],
    ["sticky_reserve_seconds", "粘性保留 (秒)", String(config.primary.sticky_reserve_seconds)]
  ]);
  addRouteEntries(entries, "compact", "Codex 压缩路由", config.compact, [
    ["upstream_mode", "压缩上游模式", config.compact.upstream_mode],
    ["model_mode", "压缩模型模式", config.compact.model_mode],
    ["model_template", "压缩联动模板", text(config.compact.model_template)],
    ["model_override", "压缩模型覆盖", text(config.compact.model_override)]
  ]);
  addRouteEntries(entries, "claude.primary", "Claude 主路由", config.claude.primary, [
    ["model_override", "主模型覆盖", text(config.claude.primary.model_override)],
    ["key_strategy", "密钥使用策略", config.claude.primary.key_strategy],
    ["rotation_opt_out", "退出自动轮换", yesNo(config.claude.primary.rotation_opt_out)],
    ["sticky_reserve_seconds", "粘性保留 (秒)", String(config.claude.primary.sticky_reserve_seconds)]
  ]);
  addRouteEntries(entries, "claude.compact", "Claude 压缩路由", config.claude.compact, [
    ["upstream_mode", "压缩上游模式", config.claude.compact.upstream_mode],
    ["model_override", "压缩模型覆盖", text(config.claude.compact.model_override)]
  ]);

  for (const role of CLAUDE_MODEL_ROLES) {
    set(
      `claude.model_map.${role}`,
      `Claude 模型映射 · ${CLAUDE_MODEL_ROLE_LABELS[role]}`,
      text(config.claude.model_map[role])
    );
  }
  for (const scene of Object.keys(CLAUDE_SCENE_LABELS) as ClaudeScene[]) {
    const target = config.claude.scene_map[scene];
    set(
      `claude.scene_map.${scene}`,
      `Claude 场景 · ${CLAUDE_SCENE_LABELS[scene]}`,
      `${target.profile_id ? target.profile_id : "跟随当前档案"} / ${target.model || "未覆盖"}`
    );
  }
  set("claude.long_context_bytes", "Claude 长上下文阈值 (字节)", String(config.claude.long_context_bytes));

  set("logging.redact_body", "日志 · 脱敏正文", yesNo(config.logging.redact_body));
  set("logging.persist_body", "日志 · 保存正文", yesNo(config.logging.persist_body));
  set("logging.keep_recent", "日志 · 每页条数", String(config.logging.keep_recent));
  set("logging.capture_dir", "日志 · 抓包目录", text(config.logging.capture_dir));
  set("logging.capture_body_max_bytes", "日志 · 抓包正文上限 (字节)", String(config.logging.capture_body_max_bytes));
  set("logging.capture_dir_max_bytes", "日志 · 抓包目录上限 (字节)", String(config.logging.capture_dir_max_bytes));
  set("logging.max_database_bytes", "日志 · 数据库上限 (字节)", String(config.logging.max_database_bytes));

  set("primary_failover.auto_schedule", "Primary 调度 · 自动调度", yesNo(config.primary_failover.auto_schedule));
  set("primary_failover.state_portability", "Primary 调度 · 状态可移植", config.primary_failover.state_portability);
  if (config.primary_failover.state_recovery_retention_hours !== undefined) {
    set(
      "primary_failover.state_recovery_retention_hours",
      "Primary 调度 · 状态恢复留存 (小时)",
      String(config.primary_failover.state_recovery_retention_hours)
    );
  }

  const fallback = config.web_search_fallback;
  for (const provider of ["mysearch", "tavily"] as const) {
    const endpoint = fallback?.[provider];
    set(`web_search_fallback.${provider}.url`, `搜索回退 · ${provider === "mysearch" ? "MySearch" : "Tavily"} 端点`, text(endpoint?.url));
    set(`web_search_fallback.${provider}.tool_name`, `搜索回退 · ${provider === "mysearch" ? "MySearch" : "Tavily"} 工具名`, text(endpoint?.tool_name));
    set(
      `web_search_fallback.${provider}.authorization_env`,
      `搜索回退 · ${provider === "mysearch" ? "MySearch" : "Tavily"} 环境变量`,
      text(endpoint?.authorization_env)
    );
  }
  set("web_search_fallback.on_error", "搜索回退 · 触发策略", text(fallback?.on_error));
  set(
    "web_search_fallback.max_searches",
    "搜索回退 · 最大搜索次数",
    fallback?.max_searches === undefined ? "未设置" : String(fallback.max_searches)
  );

  for (const scope of ["codex", "claude"] as const) {
    const state = config.profile_scopes[scope];
    const scopeLabel = scope === "codex" ? "Codex" : "Claude";
    const active = state.profiles.find((profile) => profile.id === state.active_profile_id);
    set(`profile_scopes.${scope}.active_profile_id`, `${scopeLabel} 当前档案`, active?.name ?? "独立运行配置");
    set(
      `profile_scopes.${scope}.profiles`,
      `${scopeLabel} 档案列表`,
      state.profiles.map((profile) => profile.name).join("、") || "无"
    );
    for (const profile of state.profiles) {
      addProfileEntries(entries, scope, scopeLabel, profile);
    }
  }

  set(
    "route_url_presets",
    "URL 预设",
    config.route_url_presets.map((preset) => `${preset.kind}: ${preset.base_url}`).join("；") || "无"
  );

  return entries;
}

function addRouteEntries(
  entries: Map<string, FlatEntry>,
  prefix: string,
  routeLabel: string,
  route: RouteLike,
  extra: Array<[string, string, string]>
): void {
  const set = (path: string, label: string, value: string) => {
    entries.set(`${prefix}.${path}`, { label: `${routeLabel} · ${label}`, value });
  };
  set("base_url", "上游地址", text(route.base_url));
  set("upstream_protocol", "上游协议", route.upstream_protocol);
  for (const [path, label, value] of extra) {
    set(path, label, value);
  }
  set("api_key_env", "密钥环境变量", text(route.api_key_env));
  set(
    "stored_api_key",
    "直填密钥",
    route.stored_api_key ? `已配置（尾号 ${route.stored_api_key_tail || "—"}）` : "未配置"
  );
  set("api_key_priority", "直填密钥优先级", String(route.api_key_priority ?? 0));
  set("oauth_account_id", "OAuth 连接", text(route.oauth_account_id));
  set("api_keys", "密钥池", formatKeyPool(route.api_keys));
  if (route.model_access) {
    set("model_access", "模型访问", modelAccessSummary(route.model_access));
  }
  set("extra_headers", "额外请求头名称", route.extra_header_names.join("、") || "无");
  set("proxy", "代理", route.proxy_configured ? text(route.proxy_host, "已配置") : "未配置");
}

function addProfileEntries(
  entries: Map<string, FlatEntry>,
  scope: "codex" | "claude",
  scopeLabel: string,
  profile: PublicConfigProfile
): void {
  const prefix = `profile_scopes.${scope}.profiles.${profile.id}`;
  const name = profile.name || profile.id;
  const set = (field: string, label: string, value: string | null) => {
    entries.set(`${prefix}.${field}`, {
      label: `${scopeLabel} 档案「${name}」 · ${label}`,
      value: text(value)
    });
  };
  set("name", "名称", profile.name);
  if (scope === "codex") {
    set("primary_base_url", "主路由地址", profile.primary_base_url);
    set("compact_base_url", "压缩路由地址", profile.compact_base_url);
    set("primary_state_domain_id", "状态域 ID", profile.primary_state_domain_id);
    set("primary_reasoning_effort", "推理强度", profile.primary_reasoning_effort);
    set("compact_upstream_mode", "压缩上游模式", profile.compact_upstream_mode);
    set("primary_upstream_protocol", "主路由协议", profile.primary_upstream_protocol);
    set("compact_upstream_protocol", "压缩路由协议", profile.compact_upstream_protocol);
    if (profile.primary_model_access !== undefined) {
      set("primary_model_access", "主路由模型访问", profile.primary_model_access);
    }
    if (profile.compact_model_access !== undefined) {
      set("compact_model_access", "压缩路由模型访问", profile.compact_model_access);
    }
  } else {
    set("claude_primary_base_url", "主路由地址", profile.claude_primary_base_url);
    set("claude_compact_base_url", "压缩路由地址", profile.claude_compact_base_url);
    set("claude_primary_model_override", "主模型覆盖", profile.claude_primary_model_override);
    set("claude_compact_model_override", "压缩模型覆盖", profile.claude_compact_model_override);
    set(
      "claude_model_map",
      "模型映射",
      profile.claude_model_map
        ? CLAUDE_MODEL_ROLES.map((role) => `${CLAUDE_MODEL_ROLE_LABELS[role]}=${profile.claude_model_map?.[role] || "未设置"}`).join("；")
        : null
    );
    set("claude_compact_upstream_mode", "压缩上游模式", profile.claude_compact_upstream_mode);
    set("claude_primary_upstream_protocol", "主路由协议", profile.claude_primary_upstream_protocol);
    set("claude_compact_upstream_protocol", "压缩路由协议", profile.claude_compact_upstream_protocol);
    if (profile.claude_primary_model_access !== undefined) {
      set("claude_primary_model_access", "主路由模型访问", profile.claude_primary_model_access);
    }
    if (profile.claude_compact_model_access !== undefined) {
      set("claude_compact_model_access", "压缩路由模型访问", profile.claude_compact_model_access);
    }
  }
  entries.set(`${prefix}.stored_api_key_count`, {
    label: `${scopeLabel} 档案「${name}」 · 直填密钥数量`,
    value: String(profile.stored_api_key_count)
  });
  if (profile.oauth_account_id) {
    set("oauth_account_id", "OAuth 连接", profile.oauth_account_id);
  }
  if (profile.compact_oauth_account_id) {
    set("compact_oauth_account_id", "压缩路由 OAuth 连接", profile.compact_oauth_account_id);
  }
}

function formatKeyPool(entries: PublicUpstreamConfig["api_keys"]): string {
  if (!entries || entries.length === 0) return "无";
  return entries.map((entry) => {
    const label = entry.label || entry.id;
    const priority = entry.priority ? `，优先级 ${entry.priority}` : "";
    const model = entry.model_override ? `，模型覆盖 ${entry.model_override}` : "";
    const access = entry.model_access ? `，模型访问 ${modelAccessSummary(entry.model_access)}` : "";
    const admission = entry.admission
      ? `，并发准入 并发 ${entry.admission.max_in_flight} / 等待 ${entry.admission.max_pending} / ${entry.admission.max_wait_ms}ms`
      : "";
    const rateLimit = entry.rate_limit
      ? `，速率限制 每 ${entry.rate_limit.window_ms}ms 最多 ${entry.rate_limit.max_requests} 次`
      : "";
    return `${label}（${entry.enabled ? "启用" : "停用"}${priority}${model}${access}${admission}${rateLimit}，尾号 ${entry.tail || "—"}）`;
  }).join("；");
}

function text(value: string | null | undefined, fallback = "未设置"): string {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : fallback;
}

function yesNo(value: boolean): string {
  return value ? "是" : "否";
}
