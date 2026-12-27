import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readHeaderString } from "./http-utils.js";
import type { ClientIdentityStore } from "./client-identity-store.js";
import { isNativeCodexUserAgent } from "./client-identity.js";
import { DecisionTraceCollector } from "./decision-trace.js";
import type { ServerRuntime } from "./server-runtime.js";
import { resolveRequestScopedProfile } from "./request-profile.js";
import { classifyOpenAiRequest } from "./routing.js";
import type { OpenAiRequestScope } from "./openai-proxy-shared.js";
import { proxyPrimaryRequest } from "./openai-proxy-primary.js";
import { proxyCompactRequest } from "./openai-proxy-compact.js";

/**
 * OpenAI-compatible proxy entry. Request classification, live-request tracking
 * and dispatch live here; the primary and compact flows own their own planning
 * and settlement.
 */
export async function proxyOpenAiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  runtime: ServerRuntime
): Promise<void> {
  const { configStore, logger, clientIdentity, liveRequests } = runtime;
  const startedAtIso = new Date().toISOString();
  const startedAt = performance.now();
  // Observed here rather than inside the plan builders: those also run for the
  // capability probe, which supplies synthesized headers that would poison the
  // extracted UA with a value no real client ever sent.
  observeCodexCliUserAgent(clientIdentity, readHeaderString(req.headers["user-agent"]));
  const baseConfig = configStore.get();
  const checkpointGeneration = logger.providerStateRecovery.checkpointGeneration;
  const requestProfile = resolveRequestScopedProfile(
    baseConfig,
    "codex",
    req.headers,
    req.socket.remoteAddress
  );
  const config = requestProfile?.config ?? baseConfig;
  const classification = classifyOpenAiRequest(url.pathname);
  const scope: OpenAiRequestScope = {
    requestId: randomUUID(),
    startedAtIso,
    startedAt,
    checkpointGeneration,
    requestProfile,
    pendingSyncs: [],
    trace: new DecisionTraceCollector(startedAt)
  };
  liveRequests.begin({
    request_id: scope.requestId,
    method: req.method ?? "GET",
    path: url.pathname,
    started_at: startedAtIso
  });

  try {
    if (classification.route === "compact" && classification.compactionMode !== "remote_v2") {
      await proxyCompactRequest(req, res, url, config, runtime, scope, classification);
      return;
    }

    await proxyPrimaryRequest(req, res, url, config, runtime, scope);
  } finally {
    // Keep request ownership until timed-out profile commits and their notifications finish.
    try {
      await Promise.all(scope.pendingSyncs);
    } finally {
      liveRequests.end(scope.requestId);
    }
  }
}

/**
 * Feeds a real Codex CLI request's UA into the extracted source. Only a native
 * CLI qualifies — recording a third-party client would make the proxy impersonate
 * whatever last called it, and once rewriting is on it would then re-record its
 * own synthesized value.
 */
function observeCodexCliUserAgent(
  clientIdentity: ClientIdentityStore,
  userAgent: string | null
): void {
  if (isNativeCodexUserAgent(userAgent)) {
    clientIdentity.observeCliUserAgent("codex", userAgent);
  }
}
