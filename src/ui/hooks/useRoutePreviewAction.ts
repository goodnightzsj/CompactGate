import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import type { RoutePreviewResponse } from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";

const DEFAULT_PREVIEW_BODY = JSON.stringify({ model: "gpt-5.5", stream: true }, null, 2);
const DEFAULT_PREVIEW_HEADERS = "{}";
export type RoutePreviewMethod = "GET" | "POST";

export interface RoutePreviewDraft {
  /** Whether the config page currently holds a previewable unsaved draft. */
  available: boolean;
  /** Builds the PATCH-shaped draft at submit time; may throw when the draft is invalid. */
  getPatch: () => unknown;
  /** Revision the form draft was loaded from; sent so the server rejects stale drafts. */
  revision: string | null;
  /** Revision of the saved config the form is bound to. */
  baselineRevision: string | null;
  /** Identity of the current form; changing it invalidates an included-draft preview. */
  version: unknown;
}

export function useRoutePreviewAction(
  configRevision: string | null,
  draft: RoutePreviewDraft | null = null
) {
  const [previewMethod, setPreviewMethod] = useState<RoutePreviewMethod>("POST");
  const [previewPath, setPreviewPath] = useState("/v1/responses/compact");
  const [previewBody, setPreviewBody] = useState(DEFAULT_PREVIEW_BODY);
  const [previewHeaders, setPreviewHeaders] = useState(DEFAULT_PREVIEW_HEADERS);
  const [preview, setPreview] = useState<RoutePreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [includeDraft, setIncludeDraftState] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftAvailable = draft?.available === true;
  const draftVersion = includeDraft && draftAvailable ? draft?.version : null;

  useLayoutEffect(() => {
    clearPreview();
    return () => pending.current?.abort();
  }, [configRevision]);

  // A preview that was computed from the draft no longer describes the form
  // once the operator keeps editing it or switches the draft source.
  useLayoutEffect(() => {
    clearPreview();
  }, [includeDraft, draftVersion]);

  // Saving or discarding the draft removes the opt-in with it.
  useLayoutEffect(() => {
    if (!draftAvailable && includeDraft) setIncludeDraftState(false);
  }, [draftAvailable, includeDraft]);

  async function previewRoute(event: FormEvent) {
    event.preventDefault();
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setPreviewError(null);
    setIsPreviewing(true);

    try {
      let draftPayload: { draft: unknown; revision: string } | null = null;
      if (includeDraft && draftRef.current?.available) {
        const current = draftRef.current;
        if (!current.revision || current.baselineRevision !== current.revision) {
          throw new Error("草稿版本尚未就绪，请重新加载配置后再试算草稿。");
        }
        draftPayload = { draft: current.getPatch(), revision: current.revision };
      }
      const parsedHeaders = previewHeaders.trim().length > 0 ? JSON.parse(previewHeaders) : {};
      const nextPreview = await api<RoutePreviewResponse>("/api/test-route", {
        method: "POST",
        signal: request.signal,
        body: JSON.stringify({
          method: previewMethod,
          path: previewPath,
          ...(previewMethod === "POST" ? { body: previewBody.trim() ? JSON.parse(previewBody) : {} } : {}),
          headers: parsedHeaders,
          ...(draftPayload ?? {})
        })
      });
      if (!request.signal.aborted) {
        setPreview(nextPreview);
      }
    } catch (error) {
      if (!request.signal.aborted) {
        setPreview(null);
        setPreviewError(errorSummary(error));
      }
    } finally {
      if (!request.signal.aborted) {
        pending.current = null;
        setIsPreviewing(false);
      }
    }
  }

  /**
   * A preview outranks the newest real request on the routes page, so without a
   * way to drop it the page kept showing a hypothetical route forever — every
   * subsequent real request was invisible there until a reload.
   */
  function clearPreview() {
    pending.current?.abort();
    pending.current = null;
    setPreview(null);
    setPreviewError(null);
    setIsPreviewing(false);
  }

  function setIncludeDraft(next: boolean) {
    setIncludeDraftState(next);
  }

  function edit<T>(current: T, next: T, set: (value: T) => void) {
    if (current === next) return;
    clearPreview();
    set(next);
  }

  return {
    isPreviewing,
    preview,
    previewBody,
    previewError,
    previewHeaders,
    previewMethod,
    previewPath,
    previewRoute,
    clearPreview,
    includeDraft,
    setIncludeDraft,
    setPreviewBody: (value: string) => edit(previewBody, value, setPreviewBody),
    setPreviewHeaders: (value: string) => edit(previewHeaders, value, setPreviewHeaders),
    setPreviewMethod: (value: RoutePreviewMethod) => edit(previewMethod, value, setPreviewMethod),
    setPreviewPath: (value: string) => edit(previewPath, value, setPreviewPath)
  };
}
