import { isRecord } from "./records.js";

/** Either populated nested route supersedes legacy flat fields; empty placeholders do not. */
export function hasNestedClaudeRoutes(claude: Record<string, unknown>): boolean {
  return [claude.primary, claude.compact].some(route => isRecord(route) && Object.keys(route).length > 0);
}
