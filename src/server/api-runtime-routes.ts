import type { IncomingMessage, ServerResponse } from "node:http";
import { ConfigError } from "./config.js";
import { ModelAccessDeniedError, modelAccessDeniedError } from "./model-access.js";
import { modelAccessLayerForRoute } from "./model-access-layers.js";
import { healthForConfig } from "./health.js";
import { isRecord, readJsonBody, sendJson } from "./http-utils.js";
import { primaryRouteRequestContextFromBody } from "./primary-failover.js";
import {
  classifyOpenAiRequest,
  isClaudeIngressPath,
  previewRoute
} from "./routing.js";
import { broadcastRuntimeSnapshot, runtimeStudioSnapshot, type ServerRuntime } from "./server-runtime.js";
import {
  ClientIdentityValueError,
  type ClientIdentityKindPatch,
  type ClientIdentityPatch
} from "./client-identity-store.js";
import type { ClientIdentityKind, CompactGateConfig, RoutePreviewResponse } from "../shared/types.js";
import { resolveRequestScopedProfile } from "./request-profile.js";
import { applyProfile } from "./config-profile-mutations.js";
import { ProtocolConversionError, UnsupportedClientProtocolError } from "./protocol-conversion.js";
import { handleLogApi } from "./api-log-routes.js";
import { handleModelApi } from "./api-model-routes.js";

export async function handleRuntimeApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  runtime: ServerRuntime
): Promise<boolean> {
  const { configStore, logger, studioEvents, primaryFailover, claudeKeyPool, codexVersionMonitor, clientIdentity } = runtime;
  if (req.method === "GET" && url.pathname === "/api/client-identity") {
    sendJson(res, 200, clientIdentity.status());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/client-identity") {
    const body = requireRecord(await readJsonBody(req), "client-identity body must be a JSON object.");
    try {
      const status = body.refresh === true
        ? await clientIdentity.refreshNow(readIdentityKind(body.kind))
        : await clientIdentity.update(readClientIdentityPatch(body));
      broadcastRuntimeSnapshot(runtime);
      sendJson(res, 200, status);
    } catch (error) {
      if (error instanceof ClientIdentityValueError) {
        throw new ConfigError(error.message);
      }
      throw error;
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/claude-scheduling/reset") {
    const body = requireRecord(await readJsonBody(req), "claude scheduling reset body must be a JSON object.");
    const rawProfileId = body.profile_id;
    if (rawProfileId !== undefined && rawProfileId !== null &&
      (typeof rawProfileId !== "string" || rawProfileId.length === 0)) {
      throw new ConfigError("Claude scheduling reset requires profile_id as a string or null.");
    }
    const profileId = typeof rawProfileId === "string" ? rawProfileId : null;
    const keyId = body.key_id;
    if (typeof keyId !== "string" || keyId.length === 0) {
      throw new ConfigError("Claude scheduling reset requires key_id.");
    }
    const scope = body.scope;
    if (scope !== "health" && scope !== "stickiness") {
      throw new ConfigError("Claude scheduling reset scope must be health or stickiness.");
    }
    if (body.confirm !== true) {
      throw new ConfigError("Claude scheduling reset requires confirm: true.");
    }
    const result = claudeKeyPool.resetKey(configStore.get(), profileId, keyId, scope);
    if (!result) {
      throw new ConfigError("Claude key not found.", 404);
    }
    broadcastRuntimeSnapshot(runtime);
    sendJson(res, 200, { profile_id: profileId, key_id: keyId, scope, ...result });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/primary-failover/reset") {
    const body = requireRecord(await readJsonBody(req), "primary failover reset body must be a JSON object.");
    const candidateId = body.candidate_id;
    if (typeof candidateId !== "string" || candidateId.length === 0) {
      throw new ConfigError("Primary failover reset requires candidate_id.");
    }
    const scope = body.scope;
    if (scope !== "health" && scope !== "stickiness") {
      throw new ConfigError("Primary failover reset scope must be health or stickiness.");
    }
    if (body.confirm !== true) {
      throw new ConfigError("Primary failover reset requires confirm: true.");
    }
    const result = primaryFailover.resetCandidate(configStore.get(), candidateId, scope);
    if (!result) {
      throw new ConfigError("Primary candidate not found.", 404);
    }
    broadcastRuntimeSnapshot(runtime);
    sendJson(res, 200, { candidate_id: candidateId, scope, ...result });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/primary-failover/force") {
    const body = requireRecord(await readJsonBody(req), "primary failover force body must be a JSON object.");
    const rawProfileId = body.profile_id;
    if (rawProfileId !== null && (typeof rawProfileId !== "string" || rawProfileId.length === 0)) {
      throw new ConfigError("Primary failover force requires profile_id as a string or null.");
    }
    if (body.confirm !== true) {
      throw new ConfigError("Primary failover force requires confirm: true.");
    }
    const config = configStore.get();
    if (rawProfileId === null) {
      primaryFailover.clearForcedProfileSelection();
    } else if (!primaryFailover.forceNextProfileSelection(config, rawProfileId)) {
      throw new ConfigError("Primary profile not found.", 404);
    }
    broadcastRuntimeSnapshot(runtime);
    const snapshot = primaryFailover.snapshot(config);
    sendJson(res, 200, {
      forced_profile_id: snapshot.forced_profile_id,
      forced_profile_name: snapshot.forced_profile_name
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/search-fallback/memory/clear") {
    const body = requireRecord(await readJsonBody(req), "search fallback memory clear body must be a JSON object.");
    if (body.confirm !== true) throw new ConfigError("Search fallback memory clear requires confirm: true.");
    const cleared = logger.webSearchCapabilities.clearRemembered();
    broadcastRuntimeSnapshot(runtime);
    sendJson(res, 200, { cleared });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/test-route") {
    const body = await readJsonBody(req);

    if (!isRecord(body) || typeof body.path !== "string") {
      throw new ConfigError("test-route requires a path string.");
    }

    const method = typeof body.method === "string" ? body.method.toUpperCase() : "POST";
    const requestBody = method === "GET" ? undefined : body.body;
    let usesDraft = false;
    try {
      let config: CompactGateConfig;
      if (body.draft !== undefined) {
        if (typeof body.revision !== "string") {
          throw new ConfigError("test-route draft preview requires the saved config revision.");
        }
        if (!isRecord(body.draft)) {
          throw new ConfigError("test-route draft preview must be a JSON object.");
        }
        usesDraft = true;
        config = configStore.previewPatch(body.draft, body.revision);
      } else {
        config = configStore.get();
      }
      const parsedUrl = new URL(body.path, "http://compactgate.local");
      const claudeIngress = isClaudeIngressPath(parsedUrl.pathname);
      const previewHeaders = isRecord(body.headers)
        ? Object.fromEntries(
            Object.entries(body.headers)
              .filter((entry): entry is [string, string] => typeof entry[1] === "string")
              .map(([name, value]) => [name.toLowerCase(), value])
          )
        : undefined;
      const requestProfile = resolveRequestScopedProfile(
        config,
        claudeIngress ? "claude" : "codex",
        previewHeaders ?? {},
        req.socket.remoteAddress
      );
      // Claude resolves its profile after scene detection, just as the proxy does.
      let previewConfig = claudeIngress ? config : requestProfile?.config ?? config;
      let primaryPreview: Partial<RoutePreviewResponse> = {};
      if (!claudeIngress) {
        const classification = classifyOpenAiRequest(parsedUrl.pathname, requestBody, previewHeaders);
        const usesPrimaryPlan = classification.route === "primary" ||
          classification.compactionMode === "remote_v2" ||
          (classification.route === "compact" && config.compact.upstream_mode === "primary");
        if (usesPrimaryPlan && !requestProfile) {
          const selection = primaryFailover.preview(
            config,
            primaryRouteRequestContextFromBody(
              Buffer.from(typeof requestBody === "string" ? requestBody : JSON.stringify(requestBody ?? {})),
              previewHeaders,
              parsedUrl.pathname,
              classification.route === "compact" && classification.compactionMode !== "remote_v2" ? "compact" : "primary",
              method
            )
          );
          previewConfig = selection.config;
          const profileName = selection.profileId
            ? (config.profile_scopes?.codex?.profiles ?? [])
                .find((profile) => profile.id === selection.profileId)?.name ?? selection.profileName
            : null;
          primaryPreview = {
            profile_id: selection.profileId,
            profile_name: profileName,
            profile_selection_reason: selection.reason,
            key_id: selection.keyId,
            key_label: selection.keyLabel,
            ...(selection.modelAccessError ? { model_access_error: selection.modelAccessError } : {}),
            ...(selection.skipped?.length ? {
              skipped: selection.skipped.map((item) => ({
                key_id: item.keyId ?? item.candidateId,
                key_label: item.keyLabel,
                reason: item.reason
              }))
            } : {})
          };
        }
      }
      let preview: RoutePreviewResponse = previewRoute(method, body.path, requestBody, previewConfig, previewHeaders);
      if (!claudeIngress && !primaryPreview.profile_selection_reason) {
        const previewClassification = classifyOpenAiRequest(parsedUrl.pathname, requestBody, previewHeaders);
        const usesPrimaryPlan = previewClassification.route === "primary" ||
          previewClassification.compactionMode === "remote_v2" ||
          (previewClassification.route === "compact" && previewConfig.compact.upstream_mode === "primary");
        const denial = modelAccessDeniedError(
          modelAccessLayerForRoute(
            usesPrimaryPlan ? "primary" : "compact",
            usesPrimaryPlan ? previewConfig.primary : previewConfig.compact
          ),
          preview.target_model
        );
        if (denial) {
          preview = { ...preview, model_access_error: denial.message };
        }
      }
      if (claudeIngress && preview.profile_id !== undefined) {
        const routedConfig = preview.profile_id ? applyProfile(config, "claude", preview.profile_id) : config;
        try {
          const key = claudeKeyPool.previewKey(routedConfig, preview.profile_id, previewHeaders ?? {}, preview.target_model);
          if (key) {
            preview = {
              ...preview,
              ...(key.modelOverride
                ? {
                    target_model: key.modelOverride,
                    body_rewritten: Boolean(preview.source_model && preview.source_model !== key.modelOverride)
                  }
                : {}),
              key_id: key.keyId,
              key_label: key.keyLabel,
              key_selection_reason: key.reason,
              ...(key.skipped?.length ? {
                skipped: key.skipped.map((item) => ({
                  key_id: item.keyId,
                  key_label: item.keyLabel,
                  reason: item.reason
                }))
              } : {})
            };
          }
        } catch (error) {
          if (!(error instanceof ModelAccessDeniedError)) throw error;
          preview = {
            ...preview,
            key_selection_reason: "model_not_available",
            model_access_error: error.message
          };
        }
      }
      sendJson(res, 200, {
        ...preview,
        ...(usesDraft ? { used_draft: true } : {}),
        ...(requestProfile
          ? {
              profile_id: requestProfile.profileId,
              profile_name: requestProfile.profileName,
              profile_source: requestProfile.source,
              profile_selection_reason: "explicit_profile" as const
            }
          : primaryPreview)
      });
    } catch (error) {
      if (error instanceof ProtocolConversionError) {
        sendJson(res, error.status, { error: error instanceof UnsupportedClientProtocolError
          ? { type: "invalid_request_error", code: "unsupported_protocol", message: error.message } : error.message });
        return true;
      }
      if (error instanceof TypeError) {
        throw new ConfigError("test-route path must be a valid URL or path.");
      }

      throw error;
    }
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    sendJson(res, 200, healthForConfig(
      configStore.get(), studioEvents.listen, logger, codexVersionMonitor, clientIdentity,
      primaryFailover, claudeKeyPool, configStore.oauth, runtime.captureWriter
    ));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/live") {
    sendJson(res, 200, { requests: runtime.liveRequests.snapshot() });
    return true;
  }

  if (await handleModelApi(req, res, url, runtime)) return true;
  if (await handleLogApi(req, res, url, runtime)) return true;

  if (req.method === "GET" && url.pathname === "/api/events") {
    studioEvents.subscribe(req, res, runtimeStudioSnapshot(runtime), runtime.liveRequests.snapshot());
    return true;
  }

  return false;
}

function requireRecord(body: unknown, message: string): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new ConfigError(message);
  }

  return body;
}

function readIdentityKind(value: unknown): ClientIdentityKind | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value === "codex" || value === "claude") {
    return value;
  }

  throw new ConfigError("client-identity kind must be codex or claude.");
}

function readClientIdentityPatch(body: Record<string, unknown>): ClientIdentityPatch {
  const patch: ClientIdentityPatch = {};
  if (Object.hasOwn(body, "enabled")) {
    if (typeof body.enabled !== "boolean") {
      throw new ConfigError("client-identity enabled must be a boolean.");
    }
    patch.enabled = body.enabled;
  }

  for (const kind of ["codex", "claude"] as const) {
    if (!Object.hasOwn(body, kind)) {
      continue;
    }
    patch[kind] = readClientIdentityKindPatch(
      requireRecord(body[kind], `client-identity ${kind} must be a JSON object.`),
      kind
    );
  }

  return patch;
}

function readClientIdentityKindPatch(
  body: Record<string, unknown>,
  kind: ClientIdentityKind
): ClientIdentityKindPatch {
  const patch: ClientIdentityKindPatch = {};
  if (Object.hasOwn(body, "preferred")) {
    if (body.preferred !== "extracted" && body.preferred !== "version_tracked") {
      throw new ConfigError(
        `client-identity ${kind} preferred must be extracted or version_tracked.`
      );
    }
    patch.preferred = body.preferred;
  }

  // `null` is meaningful here — it clears the manual flag and resumes automatic
  // updates — so presence is what decides, never truthiness.
  for (const field of ["extracted_user_agent", "version_tracked_user_agent"] as const) {
    if (!Object.hasOwn(body, field)) {
      continue;
    }
    const value = body[field];
    if (value !== null && typeof value !== "string") {
      throw new ConfigError(`client-identity ${kind} ${field} must be a string or null.`);
    }
    patch[field] = value;
  }

  return patch;
}
