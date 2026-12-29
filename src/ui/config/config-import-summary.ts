import type { ConfigProfileScope } from "../../shared/types.js";
import { isRecord } from "../../shared/records.js";
import { legacyProfileScope } from "../../shared/config-profile.js";
import { hasNestedClaudeRoutes } from "../../shared/claude-route-shape.js";

export type ImportState = "idle" | "reading" | "ready" | "error";
export type ImportPreviewState = "idle" | "loading" | "ready" | "error";

export type ImportSubmission = {
  fileName: string;
  status: "pending" | "success" | "error";
  error?: string;
};

export type ConfigImportSummary = {
  listen: string;
  codexPrimaryHost: string;
  codexCompactHost: string;
  claudePrimaryHost: string;
  codexProfileCount: number;
  claudeProfileCount: number;
  presetCount: number;
  keepRecent: number | null;
  hasDirectApiKeys: boolean;
};

export type ImportCandidate = {
  fileName: string;
  sizeBytes: number;
  config: Record<string, unknown>;
  summary: ConfigImportSummary;
};

export function summarizeConfigImport(config: Record<string, unknown>): ConfigImportSummary {
  const logging = readRecord(config.logging);
  const claude = readRecord(config.claude) ?? {};
  const compactRoute = readNestedString(config, ["compact", "upstream_mode"])?.trim() === "primary" ? "primary" : "compact";
  return {
    listen: typeof config.listen === "string" && config.listen.trim() ? config.listen.trim() : "默认或未声明",
    codexPrimaryHost: hostLabel(readNestedString(config, ["primary", "base_url"])),
    codexCompactHost: hostLabel(readNestedString(config, [compactRoute, "base_url"])),
    claudePrimaryHost: hostLabel(readNestedString(hasNestedClaudeRoutes(claude) ? claude.primary : claude, ["base_url"])),
    codexProfileCount: countProfiles(config, "codex"),
    claudeProfileCount: countProfiles(config, "claude"),
    presetCount: Array.isArray(config.route_url_presets) ? config.route_url_presets.length : 0,
    keepRecent: typeof logging?.keep_recent === "number" ? logging.keep_recent : null,
    hasDirectApiKeys: hasDirectApiKey(config)
  };
}

function countProfiles(config: Record<string, unknown>, scope: ConfigProfileScope): number {
  const profileScopes = readRecord(config.profile_scopes);
  const scopeState = readRecord(profileScopes?.[scope]);
  const scopedProfiles = scopeState?.profiles;
  if (Array.isArray(scopedProfiles) && scopedProfiles.length > 0) {
    return scopedProfiles.length;
  }

  return Array.isArray(config.profiles) ? config.profiles.filter(profile => legacyProfileScope(profile) === scope).length : 0;
}

function hasDirectApiKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasDirectApiKey);
  }

  if (!isRecord(value)) {
    return false;
  }

  return Object.entries(value).some(([key, child]) => {
    if (key === "api_key") {
      return typeof child === "string" && child.trim().length > 0;
    }

    return hasDirectApiKey(child);
  });
}

function readNestedString(value: unknown, path: string[]): string | null {
  let current = value;
  for (const part of path) {
    if (!isRecord(current)) {
      return null;
    }
    current = current[part];
  }

  return typeof current === "string" ? current : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function hostLabel(value: string | null): string {
  if (!value || !value.trim()) {
    return "默认或未声明";
  }

  try {
    return new URL(value).host;
  } catch {
    return "无效 URL";
  }
}
