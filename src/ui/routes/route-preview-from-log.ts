import type { RequestLogEntry } from "../../shared/types.js";
import type { RoutePreviewMethod } from "../hooks/useRoutePreviewAction.js";

export interface RoutePreviewInput {
  method: RoutePreviewMethod;
  path: string;
  body: string;
  headers: string;
}

/**
 * Seeds the route test form from a finished request so an operator can ask how
 * the same method, path and body would route under the saved configuration.
 * Stored request bodies are optional (retention may purge them); an absent body
 * stays blank and the preview submits `{}` for POST, matching the form's own
 * empty-body behavior.
 */
export function previewInputFromLog(
  entry: Pick<RequestLogEntry, "method" | "path" | "incoming_request_body">
): RoutePreviewInput {
  return {
    method: entry.method.toUpperCase() === "GET" ? "GET" : "POST",
    path: entry.path,
    body: entry.incoming_request_body ?? "",
    headers: "{}"
  };
}
