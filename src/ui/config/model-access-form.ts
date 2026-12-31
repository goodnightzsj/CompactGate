import type { ModelAccessPolicy } from "../../shared/types.js";
import type { ModelAccessFormState } from "./types.js";

export function modelAccessFromPolicy(policy: ModelAccessPolicy | undefined | null): ModelAccessFormState | null {
  if (!policy) {
    return null;
  }
  return { mode: policy.mode, modelsText: policy.models.join("\n") };
}

export function parseModelAccessModels(text: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of text.split(/[\n,，]+/)) {
    const model = part.trim();
    if (!model || seen.has(model)) {
      continue;
    }
    seen.add(model);
    models.push(model);
  }
  return models;
}

/** Convert the draft editor state into the wire policy; null clears the stored policy. */
export function modelAccessToPolicy(
  form: ModelAccessFormState | null | undefined
): ModelAccessPolicy | null {
  if (!form) {
    return null;
  }
  if (form.mode === "all") {
    return { mode: "all", models: [] };
  }
  return { mode: form.mode, models: parseModelAccessModels(form.modelsText) };
}

export function modelAccessPolicyKey(form: ModelAccessFormState | null | undefined): string {
  return JSON.stringify(modelAccessToPolicy(form));
}
