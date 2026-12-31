import type { ModelAccessMode, ModelAccessPolicy } from "./types.js";

export const MODEL_ACCESS_MODES: readonly ModelAccessMode[] = ["all", "allowlist", "denylist"];

export function isModelAccessMode(value: unknown): value is ModelAccessMode {
  return value === "all" || value === "allowlist" || value === "denylist";
}

/**
 * Exact-name check against one policy. Names are compared after trimming;
 * wildcards and regexes are not supported. An empty/absent model name (model
 * catalog probes, requests without a model) is never filtered here.
 */
export function modelAccessAllows(
  policy: ModelAccessPolicy | undefined,
  model: string | null | undefined
): boolean {
  if (!policy || policy.mode === "all") {
    return true;
  }
  const name = model?.trim() ?? "";
  if (!name) {
    return true;
  }
  const listed = policy.models.includes(name);
  return policy.mode === "allowlist" ? listed : !listed;
}

export interface ModelAccessLayer {
  /** Config field path, e.g. `primary.model_access` or `primary.api_keys[0].model_access`. */
  label: string;
  policy?: ModelAccessPolicy;
}

export interface ModelAccessDecision {
  allowed: boolean;
  deniedBy?: ModelAccessLayer;
}

/** Route and key policies intersect: every present layer must allow the model. */
export function modelAccessAllowsAll(
  layers: readonly ModelAccessLayer[],
  model: string | null | undefined
): ModelAccessDecision {
  for (const layer of layers) {
    if (layer.policy && !modelAccessAllows(layer.policy, model)) {
      return { allowed: false, deniedBy: layer };
    }
  }
  return { allowed: true };
}

export function modelAccessSummary(policy: ModelAccessPolicy | undefined): string {
  if (!policy || policy.mode === "all") {
    return "全部模型";
  }
  return policy.mode === "allowlist"
    ? `仅允许：${policy.models.join("、")}`
    : `禁止：${policy.models.join("、")}`;
}
