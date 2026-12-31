import type { ClaudeScene, RouteKind } from "../../shared/types.js";
import { CLAUDE_SCENE_LABELS, isClaudeScene } from "../../shared/claude-scheduling.js";
import { routeLabel } from "../../shared/route-meta.js";
import { CustomSelect } from "../shared/CustomSelect.js";
import { modelFilterSelectOptions } from "../shared/model-filter-options.js";
import {
  AnalyticsSegmented,
  profileFilterLabel,
  profileFilterSelectOptions,
  ROUTE_FILTER_OPTIONS,
  SCENE_FILTER_OPTIONS,
  STATUS_FILTER_OPTIONS,
  type AnalyticsProfileOption
} from "./AnalyticsShared.js";
import type { AnalyticsRouteFilter, AnalyticsSceneFilter, AnalyticsStatusFilter } from "./analytics-data.js";

/** Scope fields shared by the dashboard and usage preference objects. */
export interface AnalyticsFilterValue {
  routeFilter: AnalyticsRouteFilter;
  /** Request status scope; absent or "all" sends no `status` param. */
  statusFilter?: AnalyticsStatusFilter;
  /** Effective response model scope: undefined = all, null = unknown model. */
  modelFilter?: string | null;
  /** Claude scene scope; absent or "all" sends no `scene` param. */
  sceneFilter?: AnalyticsSceneFilter;
  /** Routing profile scope: undefined = all, null = unrecorded. */
  profileFilter?: string | null;
}

/** Filters resolved into the UI values and the stats query parameters. */
export interface ResolvedAnalyticsScope {
  routeFilter: AnalyticsRouteFilter;
  sceneFilter: AnalyticsSceneFilter;
  statusFilter: AnalyticsStatusFilter;
  modelFilter: string | null | undefined;
  profileFilter: string | null | undefined;
  statsRoute: RouteKind | undefined;
  statsScene: ClaudeScene | undefined;
  statsStatus: "normal" | "error" | undefined;
  statsModel: string | null | undefined;
  statsProfile: string | null | undefined;
}

export function resolveAnalyticsScope(value: AnalyticsFilterValue): ResolvedAnalyticsScope {
  const sceneFilter = value.sceneFilter ?? "all";
  const statusFilter = value.statusFilter ?? "all";
  return {
    routeFilter: value.routeFilter,
    sceneFilter,
    statusFilter,
    modelFilter: value.modelFilter,
    profileFilter: value.profileFilter,
    statsRoute: value.routeFilter === "all" ? undefined : value.routeFilter,
    statsScene: sceneFilter === "all" ? undefined : sceneFilter,
    statsStatus: statusFilter === "all" ? undefined : statusFilter,
    statsModel: value.modelFilter,
    statsProfile: value.profileFilter
  };
}

/** One-line scope hint shown in both filter bars; null when nothing is scoped. */
export function analyticsScopeHint(
  scope: ResolvedAnalyticsScope,
  profileOptions?: readonly AnalyticsProfileOption[]
): string | null {
  const profileScopeLabel = scope.statsProfile === undefined
    ? null
    : profileFilterLabel(profileOptions, scope.statsProfile);
  const statusScopeLabel = scope.statsStatus ? `状态：${scope.statsStatus === "error" ? "错误" : "正常"}` : null;
  const modelScopeLabel = scope.statsModel === undefined ? null : `响应模型：${scope.statsModel ?? "未识别模型"}`;
  const scopeParts = [
    scope.statsRoute ? `${routeLabel(scope.statsRoute)} 通道` : null,
    scope.statsScene ? `Claude 场景：${CLAUDE_SCENE_LABELS[scope.statsScene]}` : null,
    profileScopeLabel !== null ? `档案：${profileScopeLabel}` : null,
    statusScopeLabel,
    modelScopeLabel
  ].filter(Boolean);
  if (scopeParts.length === 0) return null;
  if (profileScopeLabel !== null || statusScopeLabel !== null || modelScopeLabel !== null) {
    return `仅统计 ${scopeParts.join(" · ")} · 下钻日志自动带上筛选`;
  }
  if (scope.statsRoute && scope.statsScene) {
    return `仅统计 ${routeLabel(scope.statsRoute)} 通道 · Claude 场景：${CLAUDE_SCENE_LABELS[scope.statsScene]} · 下钻日志自动带上筛选`;
  }
  if (scope.statsRoute) return `仅统计 ${routeLabel(scope.statsRoute)} 通道 · 下钻日志自动带上通道筛选`;
  if (scope.statsScene) return `仅统计 Claude 场景：${CLAUDE_SCENE_LABELS[scope.statsScene]} · 下钻日志自动带上场景筛选`;
  return null;
}

/**
 * Channel / status / model / scene / profile scope controls shared by the
 * dashboard and usage filter bars. `onChange` receives the merged value so
 * each page can persist its own preference object.
 */
export function AnalyticsScopeFilters({
  value,
  onChange,
  modelOptions,
  profileOptions,
  routeFieldClassName = "analytics-filter-field"
}: {
  value: AnalyticsFilterValue;
  onChange: (next: AnalyticsFilterValue) => void;
  modelOptions?: ReadonlyArray<{ model: string | null; requests: number }>;
  profileOptions?: readonly AnalyticsProfileOption[];
  /** Wrapper class of the channel segmented control; differs per page layout. */
  routeFieldClassName?: string;
}) {
  const scope = resolveAnalyticsScope(value);
  return (
    <>
      <div className={routeFieldClassName}>
        <span>通道</span>
        <AnalyticsSegmented
          label="通道筛选"
          value={scope.routeFilter}
          options={ROUTE_FILTER_OPTIONS}
          onChange={(routeFilter) => onChange({ ...value, routeFilter })}
        />
      </div>
      <CustomSelect
        label="状态"
        value={scope.statusFilter}
        options={[...STATUS_FILTER_OPTIONS]}
        onChange={(next) => onChange({
          ...value,
          statusFilter: next === "normal" || next === "error" ? next : "all"
        })}
      />
      <CustomSelect
        label="响应模型"
        className="analytics-model-filter"
        value={scope.modelFilter === undefined ? "all" : scope.modelFilter ?? ""}
        options={modelFilterSelectOptions(modelOptions, scope.modelFilter, (option) => option.requests)}
        onChange={(next) => onChange({
          ...value,
          modelFilter: next === "all" ? undefined : next === "" ? null : next
        })}
      />
      <CustomSelect
        label="Claude 场景"
        value={scope.sceneFilter}
        options={[...SCENE_FILTER_OPTIONS]}
        onChange={(next) => onChange({
          ...value,
          sceneFilter: isClaudeScene(next) ? next : "all"
        })}
      />
      <CustomSelect
        label="档案"
        value={scope.profileFilter === undefined ? "all" : scope.profileFilter ?? ""}
        options={profileFilterSelectOptions(profileOptions, scope.profileFilter)}
        onChange={(next) => onChange({
          ...value,
          profileFilter: next === "all" ? undefined : next === "" ? null : next
        })}
      />
    </>
  );
}
