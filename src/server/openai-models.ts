import type { CompactGateConfig } from "../shared/types.js";
import type { ClientIdentityStore } from "./client-identity-store.js";
import { factoryClientUserAgent } from "./config-defaults.js";
import { buildAnthropicUpstreamHeaders } from "./claude-models.js";
import { resolveRouteCredential } from "./credentials.js";
import { filterModelCatalog } from "./model-access.js";
import { modelAccessLayerForRoute } from "./model-access-layers.js";
import { buildUpstreamHeaders } from "./http-utils.js";
import type { OAuthStore } from "./oauth-store.js";
import { fetchOAuthModels } from "./oauth-transport.js";
import {
  fetchUpstreamModels,
  OPENAI_MODEL_CATALOG_HEADERS,
  type UpstreamModelsResponse
} from "./upstream-models.js";

export type OpenAiModelsResponse = UpstreamModelsResponse;

/**
 * Relays that whitelist client identity answer the model probe with 401 when it
 * arrives without one, and a bare Node request sends no `user-agent` at all.
 * Proxied traffic passes those gates because the CLI's own headers are forwarded
 * verbatim, so the probe has to introduce itself the same way to see the same
 * catalogue. A generic agent is still rejected, so the product token — not
 * merely the header's presence — is what the gate reads.
 *
 * The `user-agent` is filled from the identity store when one is supplied, which
 * keeps the probe on the same value real traffic carries. The literal below is
 * only the last resort for callers without a store.
 */
export async function fetchOpenAiModels(
  config: CompactGateConfig,
  clientIdentity?: ClientIdentityStore,
  oauth?: OAuthStore,
  signal?: AbortSignal
): Promise<OpenAiModelsResponse> {
  const credential = resolveRouteCredential("primary", config);
  const identityKind = config.primary.upstream_protocol === "anthropic_messages" ? "claude" : "codex";
  const userAgent = clientIdentity
    ? clientIdentity.userAgentFor(identityKind)
    : factoryClientUserAgent(identityKind);
  if (config.primary.oauth_account_id) {
    return withModelAccess(
      await fetchOAuthModels(config.primary, oauth, config.timeouts.primary_ms, userAgent, signal),
      config
    );
  }
  const anthropic = config.primary.upstream_protocol === "anthropic_messages";
  const buildHeaders = anthropic ? buildAnthropicUpstreamHeaders : buildUpstreamHeaders;
  return withModelAccess(await fetchUpstreamModels({
    baseUrl: config.primary.base_url,
    protocol: config.primary.upstream_protocol,
    // Identity rides in as the request baseline, which `extra_headers` overwrites,
    // so an operator can still correct any of it per route.
    headers: buildHeaders(
      {
        ...(anthropic ? { accept: "application/json", "anthropic-version": "2023-06-01" } : OPENAI_MODEL_CATALOG_HEADERS),
        ...(userAgent ? { "user-agent": userAgent } : {})
      },
      credential.apiKey,
      config.primary.extra_headers
    ),
    proxyUrl: config.primary.proxy_url,
    timeoutMs: config.timeouts.primary_ms,
    signal
  }), config);
}

function withModelAccess(response: OpenAiModelsResponse, config: CompactGateConfig): OpenAiModelsResponse {
  return {
    ...response,
    models: filterModelCatalog(response.models, modelAccessLayerForRoute("primary", config.primary))
  };
}
