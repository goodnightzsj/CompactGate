import type { IncomingHttpHeaders } from "node:http";
import { createHash } from "node:crypto";
import { endpointFromPath, isRecord, parseJsonRecord, readTrimmedString } from "./http-utils.js";
import type { PrimaryRouteRequestContext } from "./primary-failover-types.js";

export function primaryRouteRequestContextFromBody(
  rawBody: Buffer,
  headers: IncomingHttpHeaders = {},
  endpoint: string | null = null,
  modelRoute: "primary" | "compact" = "primary",
  method: string = "POST"
): PrimaryRouteRequestContext {
  const resourceId = conversationResourceId({ endpoint, method });
  // Operating on an old remote resource does not move the caller's current session.
  if (resourceId) return { endpoint, method, remoteConversationId: resourceId };
  const parsed = parseJsonRecord(rawBody);
  const model = typeof parsed?.model === "string" ? parsed.model : null;
  const previousResponseId =
    responseResourceId(endpoint, method) ??
    readTrimmedString(parsed?.previous_response_id) ??
    readTrimmedString(parsed?.previousResponseId);
  const conversation = parsed?.conversation;
  const remoteConversationId = method === "POST" && endpointFromPath(endpoint ?? "") === "/responses"
    ? readTrimmedString(isRecord(conversation) ? conversation.id : conversation) : null;

  return {
    endpoint,
    ...(method !== "POST" ? { method } : {}),
    model,
    ...(modelRoute === "compact" ? { modelRoute } : {}),
    previousResponseId,
    ...(remoteConversationId ? { remoteConversationId } : {}),
    sessionKey: readTrimmedString(parsed?.prompt_cache_key) ?? readTrimmedString(parsed?.promptCacheKey) ?? explicitSessionKey(parsed, headers),
    compactionStateKey: readCompactionStateKey(parsed)
  };
}

export function createsRemoteConversation(context: PrimaryRouteRequestContext): boolean {
  return (context.method ?? "POST") === "POST" && endpointFromPath(context.endpoint ?? "") === "/conversations";
}

export function conversationResourceId({ endpoint, method = "POST" }: PrimaryRouteRequestContext): string | null {
  const match = /^\/conversations\/([^/]+)(?:\/(items)(?:\/([^/]+))?)?$/.exec(endpointFromPath(endpoint ?? ""));
  if (!match) return null;
  const [, id, items, item] = match;
  if (!(method === "GET" || (method === "POST" && !item) || (method === "DELETE" && (!items || item)))) return null;
  return decodedResourceId(id);
}

export function responseResourceId(endpoint: string | null, method: string): string | null {
  const match = /^\/responses\/([^/]+)(?:\/(input_items|cancel))?$/.exec(endpointFromPath(endpoint ?? ""));
  if (!match) return null;
  const [, encodedId, action] = match;
  const supported = method === "GET" && action !== "cancel" ||
    method === "DELETE" && !action || method === "POST" && action === "cancel";
  if (!supported) return null;
  const id = decodedResourceId(encodedId);
  return id === "compact" || id === "input_tokens" ? null : id;
}

function decodedResourceId(encodedId: string): string | null {
  try {
    return readTrimmedString(decodeURIComponent(encodedId));
  } catch {
    // Malformed paths still reach the upstream; they cannot identify a saved resource.
    return null;
  }
}

export function normalizeRequestContext(
  context: PrimaryRouteRequestContext
): Required<PrimaryRouteRequestContext> {
  return {
    endpoint: context.endpoint ?? null,
    method: context.method ?? "POST",
    model: context.model ?? null,
    modelRoute: context.modelRoute ?? "primary",
    previousResponseId: context.previousResponseId ?? null,
    remoteConversationId: context.remoteConversationId ?? null,
    sessionKey: context.sessionKey ?? null,
    compactionStateKey: context.compactionStateKey ?? null
  };
}

/** Prompt-cache affinity alone does not establish a conversation for lossy recovery. */
export function explicitSessionKey(
  parsed: Record<string, unknown> | null,
  headers: IncomingHttpHeaders
): string | null {
  const metadata = isRecord(parsed?.metadata) ? parsed.metadata : null;
  const clientMetadata = isRecord(parsed?.client_metadata) ? parsed.client_metadata : null;
  return (
    readTrimmedString(parsed?.session_hash) ??
    readTrimmedString(parsed?.session_id) ??
    readTrimmedString(parsed?.conversation_id) ??
    readTrimmedString(clientMetadata?.thread_id) ??
    readTrimmedString(clientMetadata?.session_id) ??
    readTrimmedString(metadata?.session_hash) ??
    readTrimmedString(metadata?.session_id) ??
    readHeader(headers["x-compactgate-session"]) ??
    readHeader(headers["thread-id"]) ??
    readHeader(headers["session-id"]) ??
    readHeader(headers["x-session-id"]) ??
    readHeader(headers["x-conversation-id"]) ??
    readHeader(headers["openai-conversation-id"])
  );
}

function readCompactionStateKey(parsed: Record<string, unknown> | null): string | null {
  const input = Array.isArray(parsed?.input) ? parsed.input : null;
  if (!input) {
    return null;
  }

  const encryptedContents = input.flatMap((item) => {
    if (!isRecord(item) || item.type !== "compaction" || typeof item.encrypted_content !== "string") {
      return [];
    }

    const encryptedContent = item.encrypted_content.trim();
    return encryptedContent.length > 0 ? [encryptedContent] : [];
  });

  if (encryptedContents.length === 0) {
    return null;
  }

  return `sha256:${createHash("sha256").update(JSON.stringify(encryptedContents)).digest("hex")}`;
}

function readHeader(value: IncomingHttpHeaders[string]): string | null {
  return readTrimmedString(Array.isArray(value) ? value[0] : value);
}
