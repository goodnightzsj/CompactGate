export type LogSampleGroupDimension = "identity" | "model" | "profile" | "credential" | "endpoint" | "statusCode" | "outcome" | "errorSummary" | "scene" | "searchRecovery";

export type LogSampleGroupOrder = "calls" | "failures" | "duration" | "firstToken" | "postFirstToken" | "generation";

export interface LogSamplePreferences {
  dimension: LogSampleGroupDimension;
  order: LogSampleGroupOrder;
}

export const LOG_SAMPLE_PREFS_STORAGE_KEY = "compactgate-log-sample-prefs";

const DIMENSIONS: readonly LogSampleGroupDimension[] = ["identity", "model", "profile", "credential", "endpoint", "statusCode", "outcome", "errorSummary", "scene", "searchRecovery"];
const ORDERS: readonly LogSampleGroupOrder[] = ["calls", "failures", "duration", "firstToken", "postFirstToken", "generation"];

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readLogSamplePreferences(storage: StorageLike | null = defaultStorage()): LogSamplePreferences {
  const fallback: LogSamplePreferences = { dimension: "identity", order: "calls" };
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(LOG_SAMPLE_PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { dimension?: unknown; order?: unknown };
    return {
      dimension: DIMENSIONS.includes(parsed.dimension as LogSampleGroupDimension)
        ? parsed.dimension as LogSampleGroupDimension
        : fallback.dimension,
      order: ORDERS.includes(parsed.order as LogSampleGroupOrder)
        ? parsed.order as LogSampleGroupOrder
        : fallback.order
    };
  } catch {
    return fallback;
  }
}

export function writeLogSamplePreferences(
  preferences: LogSamplePreferences,
  storage: StorageLike | null = defaultStorage()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(LOG_SAMPLE_PREFS_STORAGE_KEY, JSON.stringify(preferences));
    return true;
  } catch {
    return false;
  }
}
