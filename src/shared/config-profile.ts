import type { CompactGateRuntimeConfig, ConfigProfileScope, SavedClaudeProfileConfig, SavedCodexProfileConfig, UpstreamConfig } from "./types.js";
import { isRecord } from "./records.js";

export function legacyProfileScope(value: unknown): ConfigProfileScope {
  const config = isRecord(value) && isRecord(value.config) ? value.config : {};
  return Object.hasOwn(config, "claude") &&
    !Object.hasOwn(config, "primary") &&
    !Object.hasOwn(config, "compact")
    ? "claude"
    : "codex";
}

export function extractScopedProfileConfig(
  runtime: CompactGateRuntimeConfig,
  scope: ConfigProfileScope
): SavedCodexProfileConfig | SavedClaudeProfileConfig {
  if (scope === "codex") {
    return { primary: { ...runtime.primary }, compact: { ...runtime.compact } };
  }
  return {
    claude: {
      primary: { ...runtime.claude.primary },
      compact: { ...runtime.claude.compact },
      model_map: { ...runtime.claude.model_map },
      scene_map: structuredClone(runtime.claude.scene_map),
      long_context_bytes: runtime.claude.long_context_bytes
    }
  };
}

export function sameScopedProfileRuntime(
  left: CompactGateRuntimeConfig,
  right: CompactGateRuntimeConfig,
  scope: ConfigProfileScope
): boolean {
  const route = (value: UpstreamConfig) => ({
    ...value,
    api_key_priority: value.api_key_priority ?? 0,
    api_keys: (value.api_keys ?? []).map(key => ({ ...key, priority: key.priority ?? 0 }))
  });
  const snapshot = (runtime: CompactGateRuntimeConfig) => {
    const routes = scope === "codex" ? { primary: runtime.primary, compact: runtime.compact } : runtime.claude;
    // Form defaults and object key order do not constitute an edit of a saved profile.
    return JSON.stringify({ ...routes, primary: route(routes.primary), compact: route(routes.compact) },
      (_key, value: unknown) => isRecord(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  };
  return snapshot(left) === snapshot(right);
}
