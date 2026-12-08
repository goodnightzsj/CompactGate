import type { RequestTransport } from "../shared/types.js";
import type { UsageFloorParts } from "../shared/usage-total.js";

// Internal merge provenance; probe and log JSON expose only the effective total.
export const reportedTotal = Symbol("reportedTotal");
export const cacheCreationBreakdown = Symbol("cacheCreationBreakdown");
export const inputTokenBreakdown = Symbol("inputTokenBreakdown");
export const outputTokenBreakdown = Symbol("outputTokenBreakdown");

export interface RequestMetadata {
  endpoint: string;
  requestType: RequestTransport;
  reasoningEffort: string | null;
  requestSummary: string | null;
}

export interface TokenUsageMetrics extends UsageFloorParts {
  cacheReadInputTokens: number | null;
  totalTokens: number | null;
  [reportedTotal]?: number | null;
  [outputTokenBreakdown]?: {
    aggregate: number | null;
    candidates: number | null;
  };
  [inputTokenBreakdown]?: {
    aggregate: number | null;
    hit: number | null;
    miss: number | null;
  };
  [cacheCreationBreakdown]?: {
    aggregate: number | null;
    fiveMinutes: number | null;
    oneHour: number | null;
  };
}
