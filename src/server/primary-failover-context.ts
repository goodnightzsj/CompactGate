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
  const parsed = parseJsonRecord(rawBody);
  const model = typeof parsed?.model === "string" ? parsed.model : null;
  const previousResponseId =
    responseResourceId(endpoint, method) ??
    readTrimmedString(parsed?.previous_response_id) ??
    readTrimmedString(parsed?.previousResponseId);

  return {
    endpoint,
    ...(method !== "POST" ? { method } : {}),
    model,
    ...(modelRoute === "compact" ? { modelRoute } : {}),
    previousResponseId,
    sessionKey: readSessionKey(parsed, headers),
    compactionStateKey: readCompactionStateKey(parsed)
  };
}

export function responseResourceId(endpoint: string | null, method: string): string | null {
  const match = /^\/responses\/([^/]+)(?:\/(input_items|cancel))?$/.exec(endpointFromPath(endpoint ?? ""));
  if (!match) return null;
  const [, encodedId, action] = match;
  const supported = method === "GET" && action !== "cancel" ||
    method === "DELETE" && !action || method === "POST" && action === "cancel";
  if (!supported) return null;
  try {
    const id = decodeURIComponent(encodedId);
    return id === "compact" || id === "input_tokens" ? null : readTrimmedString(id);
  } catch {
    // Malformed paths still reach the upstream; they cannot identify a saved response.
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
    sessionKey: context.sessionKey ?? null,
    compactionStateKey: context.compactionStateKey ?? null
  };
}

function readSessionKey(
  parsed: Record<string, unknown> | null,
  headers: IncomingHttpHeaders
): string | null {
  const metadata = isRecord(parsed?.metadata) ? parsed.metadata : null;
  const clientMetadata = isRecord(parsed?.client_metadata) ? parsed.client_metadata : null;
  return (
    readTrimmedString(parsed?.prompt_cache_key) ??
    readTrimmedString(parsed?.promptCacheKey) ??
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
