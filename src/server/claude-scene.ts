import type { IncomingHttpHeaders } from "node:http";
import type { ClaudeScene, ClaudeSceneTarget, CompactGateConfig } from "../shared/types.js";
import { applyProfile } from "./config-profile-mutations.js";
import { getProfileScopeState } from "./config-profile-scope.js";
import { isRecord, parseJsonRecord, readTrimmedString } from "./http-utils.js";
import { resolveRequestScopedProfile } from "./request-profile.js";

/**
 * Claude scene detection and request routing. Split out of `claude-models.ts`,
 * which re-exports these names so existing imports stay stable.
 */
export interface ClaudeSceneDetection {
  scene: ClaudeScene;
  text_bytes: number;
}

export interface ClaudeRequestRouting {
  config: CompactGateConfig;
  scene: ClaudeScene;
  textBytes: number;
  profileId: string | null;
  profileName: string | null;
  profileSource: "explicit" | "scene" | "active";
  sceneModel: string | null;
}

/**
 * Same identity gate the Codex probe faces: a relay that whitelists clients answers 401 without a
 * recognised `user-agent`, and neither `x-app` nor `anthropic-beta` satisfies it
 * on their own. `extra_headers` still overrides every entry here.
 */

export function detectClaudeScene(
  rawBody: Buffer,
  sourceModel: string | null,
  longContextBytes: number
): ClaudeSceneDetection {
  const parsed = parseJsonRecord(rawBody);
  if (!parsed) {
    return { scene: "default", text_bytes: 0 };
  }

  const textBytes = [parsed.system, parsed.messages, parsed.tools]
    .reduce<number>((total, value) => total + countClaudeTextBytes(value), 0);
  if (longContextBytes > 0 && textBytes >= longContextBytes) {
    return { scene: "long_context", text_bytes: textBytes };
  }
  if (sourceModel?.toLowerCase().includes("haiku")) {
    return { scene: "background", text_bytes: textBytes };
  }
  if (
    Array.isArray(parsed.tools) &&
    parsed.tools.some((tool) =>
      isRecord(tool) && readTrimmedString(tool.type)?.toLowerCase().startsWith("web_search")
    )
  ) {
    return { scene: "web_search", text_bytes: textBytes };
  }
  if (isClaudeThinkingRequested(parsed.thinking)) {
    return { scene: "thinking", text_bytes: textBytes };
  }
  if (hasClaudeImageInput(rawBody)) {
    return { scene: "image", text_bytes: textBytes };
  }
  return { scene: "default", text_bytes: textBytes };
}

export function resolveClaudeSceneTarget(
  scene: ClaudeScene,
  config: CompactGateConfig
): ClaudeSceneTarget {
  return { ...config.claude.scene_map[scene] };
}

/**
 * A `thinking` block only means thinking is on when it is not explicitly
 * disabled, matching how the protocol converters read the same field. Clients
 * that turn thinking off still send the block, so presence alone says nothing.
 */
function isClaudeThinkingRequested(value: unknown): boolean {
  return isRecord(value) && readTrimmedString(value.type)?.toLowerCase() !== "disabled";
}

export function resolveClaudeRequestRouting(
  config: CompactGateConfig,
  rawBody: Buffer,
  sourceModel: string | null,
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined
): ClaudeRequestRouting {
  const detection = detectClaudeScene(rawBody, sourceModel, config.claude.long_context_bytes);
  const explicit = resolveRequestScopedProfile(
    config,
    "claude",
    headers,
    remoteAddress
  );
  if (explicit) {
    return {
      config: explicit.config,
      scene: detection.scene,
      textBytes: detection.text_bytes,
      profileId: explicit.profileId,
      profileName: explicit.profileName,
      profileSource: "explicit",
      sceneModel: null
    };
  }

  const target = resolveClaudeSceneTarget(detection.scene, config);
  const targetProfileId = readTrimmedString(target.profile_id);
  const targetModel = readTrimmedString(target.model);
  if (targetProfileId) {
    const profile = getProfileScopeState(config, "claude").profiles.find(
      (candidate) => candidate.id === targetProfileId
    );
    return {
      config: applyProfile(config, "claude", targetProfileId),
      scene: detection.scene,
      textBytes: detection.text_bytes,
      profileId: targetProfileId,
      profileName: profile?.name ?? null,
      profileSource: "scene",
      sceneModel: targetModel
    };
  }

  const activeProfileId = config.profile_scopes?.claude?.active_profile_id ?? null;
  const activeProfile = getProfileScopeState(config, "claude").profiles.find(
    (candidate) => candidate.id === activeProfileId
  );
  return {
    config,
    scene: detection.scene,
    textBytes: detection.text_bytes,
    profileId: activeProfileId,
    profileName: activeProfile?.name ?? null,
    profileSource: targetModel ? "scene" : "active",
    sceneModel: targetModel
  };
}

export function hasClaudeImageInput(rawBody: Buffer): boolean {
  const parsed = parseJsonRecord(rawBody);
  return Array.isArray(parsed?.messages) && parsed.messages.some((message) =>
    isRecord(message) && containsClaudeImageContent(message.content)
  );
}

function countClaudeTextBytes(value: unknown): number {
  return measureClaudeText(value, (text) => Buffer.byteLength(text));
}

/**
 * Walks the text-bearing parts of an Anthropic request body, skipping image
 * payloads and structural keys, and sums whatever `measure` reports.
 */
export function measureClaudeText(value: unknown, measure: (text: string) => number): number {
  if (typeof value === "string") return measure(value);
  // Preserve grouped sums: flattening fractional token estimates can change rounding.
  const pending = [{ items: [value], index: 0, total: 0 }];
  while (pending.length) {
    const frame = pending[pending.length - 1];
    if (frame.index === frame.items.length) {
      pending.pop();
      if (!pending.length) return frame.total;
      pending[pending.length - 1].total += frame.total;
      continue;
    }
    const current = frame.items[frame.index++];
    if (typeof current === "string") {
      frame.total += measure(current);
      continue;
    }
    const items = Array.isArray(current) ? current
      : isRecord(current) && readTrimmedString(current.type)?.toLowerCase() !== "image"
        ? Object.entries(current).filter(([key]) => key !== "data" && key !== "type" && key !== "role" && key !== "media_type")
          .map(([, item]) => item)
        : [];
    if (items.length) pending.push({ items, index: 0, total: 0 });
  }
  return 0;
}

function containsClaudeImageContent(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsClaudeImageContent);
  }

  if (!isRecord(value)) {
    return false;
  }

  if (readTrimmedString(value.type)?.toLowerCase() === "image") {
    return true;
  }

  return Object.hasOwn(value, "content") && containsClaudeImageContent(value.content);
}

/**
 * Returns every role a model id plausibly belongs to, most specific first. A
 * relay id like `claude-3-7-sonnet-20250219-thinking` is both a reasoning model
 * and a sonnet, so the caller can honour a configured `reasoning` mapping while
 * still falling back to the family instead of straight to `default`.
 */
