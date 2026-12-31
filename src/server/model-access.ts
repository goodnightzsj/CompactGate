import { modelAccessAllowsAll, type ModelAccessLayer } from "../shared/model-access.js";
import type { ModelAccessPolicy } from "../shared/types.js";
import { ConfigError } from "./config-internals.js";

/** Apply the same route/key layers to a model catalogue listing. */
export function filterModelCatalog(models: string[], layers: readonly ModelAccessLayer[]): string[] {
  return models.filter((model) => modelAccessAllowsAll(layers, model).allowed);
}

/**
 * Local model access refusal. It is a 400 configuration/routing verdict, not
 * an upstream failure: callers must never record it against key health or
 * send an upstream attempt.
 */
export class ModelAccessDeniedError extends ConfigError {
  readonly code = "model_not_available";
  readonly model: string | null;

  constructor(message: string, model: string | null) {
    super(message, 400);
    this.name = "ModelAccessDeniedError";
    this.model = model;
  }
}

export function modelAccessDeniedError(
  layers: readonly ModelAccessLayer[],
  model: string | null | undefined,
  conflictWith?: string
): ModelAccessDeniedError | null {
  const decision = modelAccessAllowsAll(layers, model);
  if (decision.allowed) {
    return null;
  }
  const denied = decision.deniedBy!;
  const policy = denied.policy!;
  const name = model?.trim() || "(unknown)";
  const detail = policy.mode === "allowlist"
    ? `only allows: ${policy.models.join(", ")}`
    : `denies: ${policy.models.join(", ")}`;
  const suffix = conflictWith ? `; refusing to switch away from ${conflictWith}` : "";
  return new ModelAccessDeniedError(
    `Model "${name}" is not allowed by ${denied.label} (${detail})${suffix}.`,
    model?.trim() || null
  );
}

export function assertModelAccessAllowed(
  layers: readonly ModelAccessLayer[],
  model: string | null | undefined,
  conflictWith?: string
): void {
  const error = modelAccessDeniedError(layers, model, conflictWith);
  if (error) {
    throw error;
  }
}

export function keyModelAccessLabel(field: string, key: { id: string; label?: string }): string {
  return `${field}.api_keys[${key.label || key.id}].model_access`;
}

export function routeModelAccessLayer(
  field: string,
  policy: ModelAccessPolicy | undefined
): ModelAccessLayer {
  return { label: `${field}.model_access`, policy };
}
