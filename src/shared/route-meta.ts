import type { PrimarySelectionReason, ProviderFamily, RouteKind } from "./types.js";

export interface RouteMeta {
  route: RouteKind;
  provider: ProviderFamily;
  label: string;
  summary: string;
}

export const ROUTE_META: Record<RouteKind, RouteMeta> = {
  primary: {
    route: "primary",
    provider: "openai",
    label: "普通",
    summary: "OpenAI/Codex 主上游"
  },
  compact: {
    route: "compact",
    provider: "openai",
    label: "压缩",
    summary: "OpenAI/Codex Compact"
  },
  claude: {
    route: "claude",
    provider: "claude",
    label: "Claude",
    summary: "Anthropic Claude"
  }
};

export const PROVIDER_LABELS: Record<ProviderFamily, string> = {
  openai: "Codex/OpenAI",
  claude: "Claude"
};

export function routeLabel(route: RouteKind): string {
  return ROUTE_META[route].label;
}

export function routeProvider(route: RouteKind): ProviderFamily {
  return ROUTE_META[route].provider;
}

/** Labels for why the primary pool picked a profile; shared by logs and route previews. */
export const SELECTION_REASON_LABELS: Readonly<Record<PrimarySelectionReason, string>> = {
  explicit_profile: "显式档案",
  forced_profile: "手动切换强制",
  fixed_active: "固定当前档案",
  sticky: "会话粘性",
  priority: "优先级与健康评分",
  recovering: "候选均在冷却，选择最早恢复",
  model_not_available: "模型访问策略拒绝",
  empty: "无可用候选"
};

export function selectionReasonLabel(reason: PrimarySelectionReason | undefined): string {
  return (reason ? SELECTION_REASON_LABELS[reason] : undefined) ?? "默认";
}
