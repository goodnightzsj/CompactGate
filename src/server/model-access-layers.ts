import { enabledApiKeyPool } from "./credentials.js";
import { routeModelAccessLayer } from "./model-access.js";
import type { ModelAccessLayer } from "../shared/model-access.js";
import type { UpstreamConfig } from "../shared/types.js";

/** Route and highest-priority key policy for catalog probes, mirroring real requests. */
export function modelAccessLayerForRoute(
  field: "primary" | "compact" | "claude.primary" | "claude.compact",
  route: UpstreamConfig
): ModelAccessLayer[] {
  const topKey = enabledApiKeyPool(route)[0];
  return [
    routeModelAccessLayer(field, route.model_access),
    ...(topKey?.model_access
      ? [{ label: `${field}.api_keys[${topKey.label || topKey.id}].model_access`, policy: topKey.model_access }]
      : [])
  ];
}
