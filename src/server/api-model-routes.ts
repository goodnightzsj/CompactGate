import type { IncomingMessage, ServerResponse } from "node:http";
import { fetchClaudeModels } from "./claude-models.js";
import { ConfigError } from "./config.js";
import { isRecord, readJsonBody, sendJson, withClientDisconnectSignal } from "./http-utils.js";
import { fetchOpenAiModels } from "./openai-models.js";
import type { ServerRuntime } from "./server-runtime.js";
import { resolveRequestScopedProfile } from "./request-profile.js";
import { probeCompactCapability } from "./compact-capability-probe.js";

export async function handleModelApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  runtime: ServerRuntime
): Promise<boolean> {
  const { configStore, clientIdentity } = runtime;

  if (req.method === "POST" && url.pathname === "/api/compact/capability-probe") {
    const body = await readJsonBody(req);
    if (!isRecord(body)) {
      throw new ConfigError("compact capability probe body must be a JSON object.");
    }
    const baseConfig = configStore.get();
    const requestProfile = resolveRequestScopedProfile(
      baseConfig,
      "codex",
      req.headers,
      req.socket.remoteAddress
    );
    sendJson(res, 200, await probeCompactCapability({
      req,
      res,
      config: requestProfile?.config ?? baseConfig,
      model: body.model,
      clientIdentity,
      oauth: configStore.oauth
    }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/claude/models") {
    await withClientDisconnectSignal(req, res, async signal => {
      const models = await fetchClaudeModels(configStore.get(), clientIdentity, configStore.oauth, signal);
      if (!signal.aborted) sendJson(res, 200, models);
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/openai/models") {
    await withClientDisconnectSignal(req, res, async signal => {
      const models = await fetchOpenAiModels(configStore.get(), clientIdentity, configStore.oauth, signal);
      if (!signal.aborted) sendJson(res, 200, models);
    });
    return true;
  }

  return false;
}
