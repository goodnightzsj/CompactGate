import type { RequestTransport } from "../shared/types.js";
import type { UsageFloorParts } from "../shared/usage-total.js";

// Internal merge provenance; probe and log JSON expose only the effective total.
export const reportedTotal = Symbol("reportedTotal");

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
}
