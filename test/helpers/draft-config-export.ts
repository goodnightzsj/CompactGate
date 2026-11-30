import { buildPatchedConfig } from "../../src/server/config.js";
import type { CompactGateConfig } from "../../src/shared/types.js";
import { formToPatch } from "../../src/ui/config/config-form-state.js";
import type { ConfigFormState } from "../../src/ui/config/types.js";

/** Run the same wire payload and pure candidate builder as Studio's read-only draft POST. */
export function applyDraftToConfigExport(config: CompactGateConfig, draft: ConfigFormState): CompactGateConfig {
  return buildPatchedConfig(config, JSON.parse(JSON.stringify(formToPatch(draft))));
}
