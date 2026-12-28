import type { WebSearchFallbackTrigger } from "./types.js";

/** Short trigger labels shared by the config draft summary and the health page. */
export const WEB_SEARCH_FALLBACK_TRIGGER_LABELS: Record<WebSearchFallbackTrigger, string> = {
  unsupported: "仅原生不支持",
  search_failure: "原生失败也回退",
  always: "始终 MCP"
};

export function webSearchFallbackTriggerLabel(value: WebSearchFallbackTrigger): string {
  return WEB_SEARCH_FALLBACK_TRIGGER_LABELS[value];
}
