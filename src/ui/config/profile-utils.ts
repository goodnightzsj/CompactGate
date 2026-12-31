import type {
  ConfigProfileScope,
  PublicConfig,
  UpstreamProtocol
} from "../../shared/types.js";
import type { ProfileActionState } from "./types.js";

export function compactModeLabel(mode: "split" | "primary"): string {
  return mode === "split" ? "独立分流" : "复用主上游";
}

/** Display host of an upstream base URL; unset and unparsable values get labels. */
export function hostLabel(value: string | null): string {
  if (!value || !value.trim()) {
    return "默认或未声明";
  }

  try {
    return new URL(value).host;
  } catch {
    return "无效 URL";
  }
}

export function profileScopeState(config: PublicConfig, scope: ConfigProfileScope) {
  return config.profile_scopes?.[scope] ?? {
    profiles: scope === "codex" ? config.profiles : [],
    active_profile_id: scope === "codex" ? config.active_profile_id : null
  };
}

export function profileItemId(scope: ConfigProfileScope, profileId: string): string {
  // JSON escapes lone surrogates and literal backslashes distinctly before URI encoding.
  return `profile-${scope}-${encodeURIComponent(JSON.stringify(profileId).slice(1, -1))}`;
}

export function profileSummary(profile: PublicConfig["profiles"][number]): string[] {
  const secretCopy =
    profile.stored_api_key_count > 0
      ? `含 ${profile.stored_api_key_count} 个直填密钥`
      : "无直填密钥";

  if (profile.scope === "claude") {
    const primaryModel = profile.claude_primary_model_override?.trim();
    return [
      `Claude ${profile.claude_primary_host ?? "未配置"}`,
      `主 ${upstreamProtocolLabel(profile.claude_primary_upstream_protocol)}`,
      `主模型 ${primaryModel || "透传"}`,
      secretCopy
    ];
  }

  return [
    `Codex ${profile.primary_host ?? "未配置"} / ${profile.compact_host ?? "未配置"}`,
    `主 ${upstreamProtocolLabel(profile.primary_upstream_protocol)}`,
    `压缩 ${upstreamProtocolLabel(profile.compact_upstream_protocol)}`,
    `Codex compact ${compactModeLabel(profile.compact_upstream_mode ?? "primary")}`,
    secretCopy
  ];
}

export function profileMatchesQuery(
  profile: PublicConfig["profiles"][number],
  query: string
): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return true;
  }
  const haystack = [
    profile.name,
    profile.id,
    profile.scope,
    profileSummary(profile).join(" "),
    profile.primary_host,
    profile.compact_host,
    profile.claude_primary_host,
    profile.claude_compact_host,
    profile.primary_base_url,
    profile.compact_base_url,
    profile.claude_primary_base_url,
    profile.claude_compact_base_url,
    profile.primary_reasoning_effort,
    profile.claude_primary_model_override,
    profile.claude_compact_model_override,
    profile.claude_model_map ? JSON.stringify(profile.claude_model_map) : "",
    upstreamProtocolLabel(profile.primary_upstream_protocol),
    upstreamProtocolLabel(profile.compact_upstream_protocol),
    upstreamProtocolLabel(profile.claude_primary_upstream_protocol),
    upstreamProtocolLabel(profile.claude_compact_upstream_protocol),
    profile.oauth_account_id ? "OAuth 连接" : "",
    profile.oauth_account_id,
    profile.compact_oauth_account_id
  ].filter(Boolean).join(" ").toLocaleLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function upstreamProtocolLabel(protocol: UpstreamProtocol | null): string {
  switch (protocol) {
    case "openai_responses":
      return "OpenAI Responses";
    case "anthropic_messages":
      return "Anthropic Messages";
    case "openai_chat":
      return "OpenAI Chat";
    case null:
      return "未配置";
  }
}

export function profileActionLabel(state: ProfileActionState): string {
  switch (state) {
    case "saving":
      return "正在保存档案";
    case "saved":
      return "档案已保存";
    case "updating":
      return "正在更新档案";
    case "updated":
      return "档案已更新";
    case "reordering":
      return "正在保存排序";
    case "reordered":
      return "档案排序已保存";
    case "duplicating":
      return "正在复制档案";
    case "duplicated":
      return "档案已复制";
    case "deleting":
      return "正在删除档案";
    case "deleted":
      return "档案已删除";
    case "applying":
      return "正在应用档案";
    case "applied":
      return "档案已应用";
    case "error":
      return "档案操作失败";
    case "idle":
      return "档案操作就绪";
  }
}

export function nextUniqueProfileName(baseName: string, existingNames: string[]): string {
  const existing = new Set(existingNames);
  if (!existing.has(baseName)) {
    return baseName;
  }

  for (let index = 2; ; index += 1) {
    const candidate = `${baseName} ${index}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
}

export function isProfileActionBusy(state: ProfileActionState): boolean {
  return (
    state === "saving" ||
    state === "updating" ||
    state === "reordering" ||
    state === "duplicating" ||
    state === "deleting" ||
    state === "applying"
  );
}
