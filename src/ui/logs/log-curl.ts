import type { RequestLogEntry } from "../../shared/types.js";

/** Fields needed to reproduce a logged request as a shell command. */
export type CurlLogInput = Pick<RequestLogEntry, "method" | "path" | "incoming_request_body" | "request_type">;

/** POSIX single-quote wrapping; embedded single quotes close, escape and reopen. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Rebuilds a copy-pasteable curl command for one logged request. Only the
 * method, client path and persisted incoming body are available — request
 * headers other than content-type are not stored, so they are not invented.
 * Streaming requests get `-N` so curl prints server-sent events as they arrive.
 */
export function buildLogCurlCommand(entry: CurlLogInput, origin: string): string {
  const method = entry.method.toUpperCase();
  const base = origin.replace(/\/+$/, "");
  const path = entry.path.startsWith("/") ? entry.path : `/${entry.path}`;
  const parts = ["curl", "-sS"];
  if (entry.request_type === "stream") parts.push("-N");
  if (method !== "GET") parts.push("-X", method);
  parts.push(shellQuote(`${base}${path}`));
  if (entry.incoming_request_body) {
    parts.push("-H", shellQuote("content-type: application/json"), "--data-raw", shellQuote(entry.incoming_request_body));
  }
  return parts.join(" ");
}
