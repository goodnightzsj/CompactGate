import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { ConfigError } from "./config-internals.js";
import type { LogStatusKind, RouteKind } from "../shared/types.js";
import { isRecord, readTrimmedString } from "../shared/records.js";
import { decodeContentBody } from "./content-coding.js";
export { isRecord, readTrimmedString };

const DEFAULT_MAX_DECODED_BODY_BYTES = 32 * 1024 * 1024;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);
const INTERNAL_REQUEST_HEADERS = new Set(["x-compactgate-profile", "x-compactgate-profile-encoded"]);

function hopByHopHeaders(headers: IncomingHttpHeaders): Set<string> {
  const names = new Set(HOP_BY_HOP_HEADERS);
  for (const token of (readHeaderString(headers.connection) ?? "").split(",")) {
    names.add(token.trim().toLowerCase());
  }
  return names;
}

export function buildUpstreamHeaders(
  headers: IncomingHttpHeaders,
  apiKey: string | null,
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const next: Record<string, string> = Object.create(null);
  const hopHeaders = hopByHopHeaders(headers);

  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (
      hopHeaders.has(lowerName) ||
      INTERNAL_REQUEST_HEADERS.has(lowerName) ||
      lowerName === "host"
    ) {
      continue;
    }

    if (typeof value === "string") {
      next[lowerName] = value;
    } else if (Array.isArray(value)) {
      next[lowerName] = value.join(", ");
    }
  }

  Object.assign(next, extraHeaders);

  if (apiKey) {
    next.authorization = `Bearer ${apiKey}`;
  }

  return next;
}

export function copyResponseHeaders(headers: IncomingHttpHeaders, res: ServerResponse): void {
  const hopHeaders = hopByHopHeaders(headers);
  for (const [name, value] of Object.entries(headers)) {
    if (hopHeaders.has(name.toLowerCase()) || value === undefined) {
      continue;
    }

    res.setHeader(name, value);
  }
}

export async function readJsonBody(req: IncomingMessage, { required = false } = {}): Promise<unknown> {
  const rawBody = await readRawBody(req);
  if (rawBody.byteLength === 0) {
    if (required) throw new ConfigError("A non-empty JSON document is required.");
    return {};
  }

  return JSON.parse(decodeBodyText(rawBody)) as unknown;
}

export class RequestBodyTooLargeError extends Error {
  constructor() {
    super("Request body is too large.");
  }
}

export function readRawBody(
  req: IncomingMessage,
  limitBytes?: number,
  signal?: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const settle = (finish: () => void) => {
      if (settled) {
        return;
      }

      settled = true;
      try {
        finish();
      } finally {
        chunks.length = 0;
        signal?.removeEventListener("abort", abort);
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("aborted", rejectClientAbort);
        req.off("close", rejectClientAbort);
      }
    };

    const rejectClientAbort = () => {
      if (req.complete) {
        return;
      }

      settle(() => reject(new Error("Client disconnected before request body completed.")));
    };

    const abort = () => {
      req.pause();
      settle(() => reject(signal!.reason));
    };
    const onData = (chunk: Buffer) => {
      if (settled) {
        return;
      }

      total += chunk.byteLength;
      if (limitBytes !== undefined && total > limitBytes) {
        settle(() => reject(new RequestBodyTooLargeError()));
        req.resume();
        return;
      }

      chunks.push(chunk);
    };

    const onEnd = () => {
      settle(() => resolve(Buffer.concat(chunks)));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", (error) => {
      settle(() => reject(error));
    });

    req.on("aborted", rejectClientAbort);
    req.on("close", rejectClientAbort);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export function readHeaderString(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    const joined = value.join(", ").trim();
    return joined.length > 0 ? joined : null;
  }

  const text = value?.trim();
  return text && text.length > 0 ? text : null;
}


export function endpointFromPath(pathname: string): string {
  if (pathname === "/v1") {
    return "/";
  }

  if (pathname.startsWith("/v1/")) {
    return pathname.slice(3);
  }

  return pathname || "/";
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): Buffer | undefined {
  if (res.headersSent) {
    res.end();
    return;
  }

  const body = Buffer.from(JSON.stringify(payload, null, 2));
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(body.byteLength));
  res.end(body);
  return body;
}

export async function withClientDisconnectSignal(
  req: IncomingMessage,
  res: ServerResponse,
  operation: (signal: AbortSignal) => Promise<void>
): Promise<void> {
  if (req.aborted || res.destroyed) return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once("aborted", abort);
  res.once("close", abort);
  try {
    await operation(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    req.off("aborted", abort);
    res.off("close", abort);
  }
}

export function statusForError(error: unknown): number {
  if (error instanceof ConfigError) {
    // A lost write (409) and a missing profile (404) are not malformed payloads;
    // the client has to be able to tell them apart without matching English
    // prose, so `status` carries the distinction from the throw site.
    return error.status ?? 400;
  }

  if (error instanceof RequestBodyTooLargeError) {
    return 413;
  }

  if (error instanceof SyntaxError) {
    return 400;
  }

  return 500;
}

export function summaryForError(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error.";
}

export function parseRouteFilter(value: string | null): RouteKind | undefined {
  if (value === "primary" || value === "compact" || value === "claude") {
    return value;
  }

  return undefined;
}

export function parseStatusFilter(value: string | null): LogStatusKind | undefined {
  return value === "normal" || value === "error" ? value : undefined;
}

export function parseHostFilter(value: string | null): string | undefined {
  const host = value?.trim();
  return host && host.length > 0 ? host : undefined;
}

export function parseSearchFilter(value: string | null): string | undefined {
  const keyword = value?.trim();
  return keyword && keyword.length > 0 ? keyword : undefined;
}

export function parsePositiveInteger(value: string | null, fallback: number): number {
  const parsed = parseDecimalInteger(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return fallback;
  }

  return Math.min(parsed, 2_000);
}

export function parseNonNegativeInteger(value: string | null, fallback: number): number {
  const parsed = parseDecimalInteger(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return fallback;
  }

  return parsed;
}

function parseDecimalInteger(value: string | null): number {
  return value && /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

export function decodeBodyText(body: Buffer): string {
  if (body.byteLength === 0) {
    return "";
  }

  if (!looksLikeGzip(body) && !looksLikeZstd(body)) {
    return body.toString("utf8");
  }

  try {
    const decoded = decodeContentBody(body, looksLikeGzip(body) ? "gzip" : "zstd", DEFAULT_MAX_DECODED_BODY_BYTES);
    return decoded.toString("utf8");
  } catch {
    return "";
  }
}

export function parseJsonRecord(buffer: Buffer): Record<string, unknown> | null {
  const text = decodeBodyText(buffer);

  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function looksLikeGzip(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

export function looksLikeZstd(buffer: Buffer): boolean {
  if (buffer.length < 4) return false;
  const magic = buffer.readUInt32LE();
  return magic === 0xfd2fb528 || (magic >= 0x184d2a50 && magic <= 0x184d2a5f);
}

export function appendHeaderToken(value: string | undefined, token: string): string {
  const tokens = (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!tokens.includes(token)) {
    tokens.push(token);
  }
  return tokens.join(",");
}
