import { CLAUDE_SCENE_LABELS } from "../../shared/claude-scheduling.js";
import { requestResultCategoryLabel } from "../../shared/result-category.js";
import { streamOutcomeLabel } from "../../shared/stream-outcome.js";
import { logSearchRecoveryFilterLabel } from "../../shared/web-search-recovery.js";
import type {
  ClaudeScene,
  LogSearchRecoveryFilter,
  RequestResultCategory,
  StreamOutcome
} from "../../shared/types.js";
import { formatDurationMs } from "../shared/format.js";

/** Advanced log filter fields whose labels the logs toolbar and samples scope share. */
export interface LogAdvancedFilterSource {
  responseModelFilter?: string | null;
  keyNameFilter?: string | null;
  /** Exact routing profile id; null selects rows without a recorded profile. */
  profileIdFilter?: string | null;
  profileOptions?: ReadonlyArray<{ value: string; label: string }>;
  outcomeFilter?: StreamOutcome | null;
  resultCategoryFilter?: RequestResultCategory | null;
  endpointFilter?: string;
  statusCodeFilter?: number;
  errorSummaryFilter?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  minFirstTokenMs?: number;
  maxFirstTokenMs?: number;
  minPostFirstTokenMs?: number;
  maxPostFirstTokenMs?: number;
  minGenerationTps?: number;
  maxGenerationTps?: number;
  searchRecoveryFilter?: LogSearchRecoveryFilter;
  sceneFilter?: ClaudeScene;
}

/**
 * One label per active advanced filter, in the order the logs toolbar lists
 * them. Both the logs "更多筛选" summary and the samples scope line build on
 * this list so the same filter never reads two different ways.
 */
export function logAdvancedFilterLabels(filters: LogAdvancedFilterSource): string[] {
  const profileLabel = filters.profileIdFilter === undefined
    ? null
    : !filters.profileIdFilter
      ? "未记录档案"
      : filters.profileOptions?.find((option) => option.value === filters.profileIdFilter)?.label
        ?? filters.profileIdFilter;
  return [
    filters.responseModelFilter !== undefined ? `响应模型：${filters.responseModelFilter ?? "未识别模型"}` : null,
    filters.keyNameFilter !== undefined ? `凭据：${filters.keyNameFilter ?? "未标注凭据"}` : null,
    profileLabel !== null ? `档案：${profileLabel}` : null,
    filters.outcomeFilter !== undefined ? `结果：${streamOutcomeLabel(filters.outcomeFilter)}` : null,
    filters.resultCategoryFilter !== undefined
      ? `结果类别：${requestResultCategoryLabel(filters.resultCategoryFilter)}`
      : null,
    filters.endpointFilter !== undefined ? `端点：${filters.endpointFilter}` : null,
    filters.statusCodeFilter !== undefined ? `状态码：${filters.statusCodeFilter}` : null,
    filters.errorSummaryFilter !== undefined ? `错误：${filters.errorSummaryFilter}` : null,
    filters.minDurationMs !== undefined ? `耗时 ≥ ${formatDurationMs(filters.minDurationMs)}` : null,
    filters.maxDurationMs !== undefined ? `耗时 < ${formatDurationMs(filters.maxDurationMs)}` : null,
    filters.minFirstTokenMs !== undefined ? `首响应 ≥ ${formatDurationMs(filters.minFirstTokenMs)}` : null,
    filters.maxFirstTokenMs !== undefined ? `首响应 < ${formatDurationMs(filters.maxFirstTokenMs)}` : null,
    filters.minPostFirstTokenMs !== undefined
      ? `首响应后耗时 ≥ ${formatDurationMs(filters.minPostFirstTokenMs)}`
      : null,
    filters.maxPostFirstTokenMs !== undefined
      ? `首响应后耗时 < ${formatDurationMs(filters.maxPostFirstTokenMs)}`
      : null,
    filters.minGenerationTps !== undefined ? `生成速度 ≥ ${filters.minGenerationTps} tok/s` : null,
    filters.maxGenerationTps !== undefined ? `生成速度 < ${filters.maxGenerationTps} tok/s` : null,
    filters.searchRecoveryFilter !== undefined
      ? `搜索回退：${logSearchRecoveryFilterLabel(filters.searchRecoveryFilter)}`
      : null,
    filters.sceneFilter !== undefined ? `Claude 场景：${CLAUDE_SCENE_LABELS[filters.sceneFilter]}` : null
  ].filter((item): item is string => Boolean(item));
}
