import type { IncomingHttpHeaders } from "node:http";
import {
  brotliDecompressSync,
  gunzipSync,
  inflateSync,
  zstdDecompressSync
} from "node:zlib";
import { isRecord, readTrimmedString } from "../shared/records.js";
import { DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES, MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES } from "./upstream-response-buffer.js";
import { completeZstdFrames } from "./zstd-frames.js";
export { isRecord, readTrimmedString };

export function decodeResponseText(
  buffer: Buffer,
  headers: IncomingHttpHeaders = {}
): string | null {
  const decoded = tryDecodeResponse(buffer, headers);
  if (!decoded) {
    return null;
  }

  return decoded.toString("utf8");
}

export function parseJsonRecord(buffer: Buffer): Record<string, unknown> | null {
  const text = decodeResponseText(buffer);
  if (text === null) {
    return null;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}


export function readNestedNumber(value: unknown, key: string): number | null {
  return isRecord(value) ? readNumber(value[key]) : null;
}

export function readFirstNumber(value: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const number = readNumber(value[key]);
    if (number !== null) {
      return number;
    }
  }

  return null;
}

export function readNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  if (typeof value === "string") {
    const text = value.trim();
    const number = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    return Number.isSafeInteger(number) ? number : null;
  }

  return null;
}

export function readHeader(value: string | string[] | number | undefined): string | null {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.join(", ");
  }

  return typeof value === "number" ? String(value) : null;
}


function tryDecodeResponse(buffer: Buffer, headers: IncomingHttpHeaders): Buffer | null {
  const contentEncoding = readHeader(headers["content-encoding"])?.toLowerCase() ?? "";
  const encoding = contentEncoding.includes("br") ? "br"
    : contentEncoding.includes("gzip") || looksLikeGzip(buffer) ? "gzip"
    : contentEncoding.includes("deflate") ? "deflate" : contentEncoding.includes("zstd") ? "zstd" : "identity";
  const maxBytes = readHeader(headers["content-type"])?.toLowerCase().includes("text/event-stream")
    ? DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES : MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES;
  return decodeEncodedBody(buffer, encoding, maxBytes);
}

export function decodeEncodedBody(buffer: Buffer, encoding: string, maxOutputLength: number): Buffer | null {
  try {
    switch (encoding) {
      case "identity": return buffer;
      case "br": return brotliDecompressSync(buffer, { maxOutputLength });
      case "x-gzip":
      case "gzip": return gunzipSync(buffer, { maxOutputLength });
      case "deflate": return inflateSync(buffer, { maxOutputLength });
      case "zstd": return completeZstdFrames(buffer) ? zstdDecompressSync(buffer, { maxOutputLength }) : null;
      default: return null;
    }
  } catch {
    return null;
  }
}

function looksLikeGzip(buffer: Buffer): boolean {
  return buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}
