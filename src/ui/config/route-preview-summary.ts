import type { RoutePreviewResponse } from "../../shared/types.js";

/**
 * Whitelisted, shareable summary of one route preview result. It keeps the
 * routing decision fields shown on the page and never copies the raw
 * upstream URL, so embedded credentials or query tokens cannot leak.
 */
export interface RoutePreviewSummary {
  version: 1;
  generated_at: string;
  request: {
    method: string;
    path: string;
  };
  result: {
    route: RoutePreviewResponse["route"];
    compaction_mode: RoutePreviewResponse["compaction_mode"];
    detection_source: RoutePreviewResponse["detection_source"];
    upstream_origin: string;
    upstream_path: string;
    upstream_host: string;
    ingress_protocol: RoutePreviewResponse["ingress_protocol"];
    upstream_protocol: RoutePreviewResponse["upstream_protocol"];
    translation_mode: RoutePreviewResponse["translation_mode"];
    source_model: string | null;
    target_model: string | null;
    body_rewritten: boolean;
    stream_removed: boolean;
    used_draft: boolean;
    profile_id: string | null;
    profile_name: string | null;
    profile_source: RoutePreviewResponse["profile_source"] | null;
    profile_selection_reason: RoutePreviewResponse["profile_selection_reason"] | null;
    key_id: string | null;
    key_label: string | null;
    key_selection_reason: RoutePreviewResponse["key_selection_reason"] | null;
    skipped?: NonNullable<RoutePreviewResponse["skipped"]>;
    claude_scene: RoutePreviewResponse["claude_scene"] | null;
    scene_text_bytes: number | null;
  };
}

function safeUpstreamParts(upstreamUrl: string): { origin: string; pathname: string } {
  try {
    const parsed = new URL(upstreamUrl);
    return { origin: parsed.origin, pathname: parsed.pathname };
  } catch {
    return { origin: "", pathname: "" };
  }
}

export function buildRoutePreviewSummary(
  preview: RoutePreviewResponse,
  now: Date = new Date()
): RoutePreviewSummary {
  const upstream = safeUpstreamParts(preview.upstream_url);
  return {
    version: 1,
    generated_at: now.toISOString(),
    request: {
      method: preview.method,
      path: preview.path
    },
    result: {
      route: preview.route,
      compaction_mode: preview.compaction_mode ?? null,
      detection_source: preview.detection_source ?? null,
      upstream_origin: upstream.origin,
      upstream_path: upstream.pathname,
      upstream_host: preview.upstream_host,
      ingress_protocol: preview.ingress_protocol,
      upstream_protocol: preview.upstream_protocol,
      translation_mode: preview.translation_mode,
      source_model: preview.source_model ?? null,
      target_model: preview.target_model ?? null,
      body_rewritten: preview.body_rewritten,
      stream_removed: preview.stream_removed,
      used_draft: preview.used_draft === true,
      profile_id: preview.profile_id ?? null,
      profile_name: preview.profile_name ?? null,
      profile_source: preview.profile_source ?? null,
      profile_selection_reason: preview.profile_selection_reason ?? null,
      key_id: preview.key_id ?? null,
      key_label: preview.key_label ?? null,
      key_selection_reason: preview.key_selection_reason ?? null,
      ...(preview.skipped?.length ? {
        skipped: preview.skipped.map((item) => ({
          key_id: item.key_id,
          key_label: item.key_label,
          reason: item.reason
        }))
      } : {}),
      claude_scene: preview.claude_scene ?? null,
      scene_text_bytes: preview.scene_text_bytes ?? null
    }
  };
}

export function serializeRoutePreviewSummary(
  preview: RoutePreviewResponse,
  now: Date = new Date()
): string {
  return JSON.stringify(buildRoutePreviewSummary(preview, now), null, 2);
}
