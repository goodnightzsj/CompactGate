import type {
  PrimaryRouteRequestContext,
  PrimaryRouteResult,
  PrimaryRouteSelection
} from "./primary-failover-types.js";
import {
  enforceMaxEntries,
  normalizeMaxEntries,
  rememberMapEntry
} from "./primary-failover-limits.js";
import { readResponseId } from "./primary-failover-result.js";
import { conversationResourceId, createsRemoteConversation, responseResourceId } from "./primary-failover-context.js";

const SESSION_STICKY_TTL_MS = 30 * 60 * 1000;
const CONTINUATION_STICKY_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_STICKY_ENTRIES = 2_048;

interface StickyEntry {
  profileId: string;
  expiresAt: number;
}

interface StickyOwners {
  session: StickyEntry | undefined;
  compaction: StickyEntry | undefined;
}

export class PrimaryStickinessStore {
  private readonly sessionStickiness = new Map<string, StickyEntry>();

  private readonly continuationStickiness = new Map<string, StickyEntry>();

  private readonly remoteConversationOwners = new Map<string, StickyEntry>();

  private readonly compactionStateStickiness = new Map<string, StickyEntry>();

  private readonly maxEntries: number;

  constructor(maxEntries?: number) {
    this.maxEntries = normalizeMaxEntries(maxEntries, DEFAULT_MAX_STICKY_ENTRIES);
  }

  clear(): void {
    this.sessionStickiness.clear();
    this.continuationStickiness.clear();
    this.remoteConversationOwners.clear();
    this.compactionStateStickiness.clear();
  }

  /** Drop only the pins that point at the given candidates; returns how many were removed. */
  forgetProfiles(profileIds: Set<string>): number {
    let removed = 0;
    for (const map of [
      this.sessionStickiness,
      this.continuationStickiness,
      this.remoteConversationOwners,
      this.compactionStateStickiness
    ]) {
      for (const [key, entry] of map.entries()) {
        if (profileIds.has(entry.profileId)) {
          map.delete(key);
          removed += 1;
        }
      }
    }
    return removed;
  }

  selectProfileId(
    context: Required<PrimaryRouteRequestContext>,
    isUsable: (profileId: string) => boolean
  ): string | null {
    const stickyProfileIds = [
      context.previousResponseId
        ? this.continuationStickiness.get(context.previousResponseId)?.profileId
        : null,
      context.remoteConversationId ? this.remoteConversationOwners.get(context.remoteConversationId)?.profileId : null,
      context.compactionStateKey
        ? this.compactionStateStickiness.get(context.compactionStateKey)?.profileId
        : null,
      context.sessionKey
        ? this.sessionStickiness.get(context.sessionKey)?.profileId
        : null
    ];

    for (const profileId of stickyProfileIds) {
      if (profileId && isUsable(profileId)) {
        return profileId;
      }
    }

    return null;
  }

  findProfileId(context: Required<PrimaryRouteRequestContext>): string | null {
    return this.selectProfileId(context, () => true);
  }

  /** Count live pins per candidate without pruning expired entries. */
  activeCounts(now: number): Map<string, number> {
    const counts = new Map<string, number>();
    for (const map of [
      this.sessionStickiness,
      this.continuationStickiness,
      this.remoteConversationOwners,
      this.compactionStateStickiness
    ]) {
      for (const entry of map.values()) {
        if (entry.expiresAt > now) {
          counts.set(entry.profileId, (counts.get(entry.profileId) ?? 0) + 1);
        }
      }
    }
    return counts;
  }

  captureOwners(context: Required<PrimaryRouteRequestContext>): StickyOwners {
    return {
      session: context.sessionKey ? this.sessionStickiness.get(context.sessionKey) : undefined,
      compaction: context.compactionStateKey ? this.compactionStateStickiness.get(context.compactionStateKey) : undefined
    };
  }

  rememberRequest(
    context: Required<PrimaryRouteRequestContext>,
    profileId: string,
    now: number
  ): void {
    if (context.sessionKey && !responseResourceId(context.endpoint, context.method)) {
      this.rememberStickyEntry(this.sessionStickiness, context.sessionKey, {
        profileId,
        expiresAt: now + SESSION_STICKY_TTL_MS
      }, now);
    }
    if (context.previousResponseId) {
      const owner = this.continuationStickiness.get(context.previousResponseId);
      // A fallback reservation cannot prove that an existing response changed accounts.
      if (!owner || owner.profileId === profileId) {
        this.rememberStickyEntry(this.continuationStickiness, context.previousResponseId, {
          profileId,
          expiresAt: now + CONTINUATION_STICKY_TTL_MS
        }, now);
      }
    }
  }

  rememberResponse(
    selection: PrimaryRouteSelection,
    result: PrimaryRouteResult,
    now: number,
    candidateId: string,
    allowRebind: boolean,
    owners?: StickyOwners
  ): void {
    if (!candidateId) {
      return;
    }

    const responseId = conversationResourceId(selection.context) ? null : readResponseId(result);
    const createdConversation = createsRemoteConversation(selection.context);
    if (responseId && !createdConversation) {
      this.rememberStickyEntry(this.continuationStickiness, responseId, {
        profileId: candidateId,
        expiresAt: now + CONTINUATION_STICKY_TTL_MS
      }, now);
    }
    const conversationId = createdConversation ? responseId : selection.context.remoteConversationId;
    if (conversationId && selection.config.primary.upstream_protocol === "openai_responses" &&
      selection.context.method !== "DELETE" && result.status >= 200 && result.status < 300 &&
      (result.streamOutcome == null || result.streamOutcome === "success") && !result.errorSummary) {
      const owner = this.remoteConversationOwners.get(conversationId);
      // A confirmed native access can restore a lost owner, not replace a live one.
      if (!owner || owner.expiresAt <= now || owner.profileId === candidateId) {
        this.rememberStickyEntry(this.remoteConversationOwners, conversationId, {
          profileId: candidateId, expiresAt: now + CONTINUATION_STICKY_TTL_MS
        }, now);
      }
    }
    // Reading or mutating an old resource cannot move the current conversation.
    if (responseResourceId(selection.context.endpoint, selection.context.method)) return;
    for (const [map, key, ttl, selectedOwner] of [
      [this.sessionStickiness, selection.context.sessionKey, SESSION_STICKY_TTL_MS, owners?.session],
      [this.compactionStateStickiness, selection.context.compactionStateKey, CONTINUATION_STICKY_TTL_MS, owners?.compaction]
    ] as const) {
      if (!key) continue;
      const owner = map.get(key);
      // Concurrent success can establish affinity, but cannot reclaim a migrated binding.
      if (owner && owner.expiresAt > now && owner.profileId !== candidateId &&
        (!allowRebind || owner !== selectedOwner)) continue;
      this.rememberStickyEntry(map, key, {
        profileId: candidateId,
        expiresAt: now + ttl
      }, now);
    }
  }

  cleanup(now: number): void {
    cleanupStickyMap(this.sessionStickiness, now);
    cleanupStickyMap(this.continuationStickiness, now);
    cleanupStickyMap(this.remoteConversationOwners, now);
    cleanupStickyMap(this.compactionStateStickiness, now);
  }

  private rememberStickyEntry(
    map: Map<string, StickyEntry>,
    key: string,
    entry: StickyEntry,
    now: number
  ): void {
    const previous = map.get(key);
    // A refresh preserves the ownership term; replacement or expiry starts a new one.
    if (previous && previous.profileId === entry.profileId && previous.expiresAt > now) {
      previous.expiresAt = entry.expiresAt;
      entry = previous;
    }
    rememberMapEntry(map, key, entry);
    enforceMaxEntries(map, this.maxEntries);
  }
}

function cleanupStickyMap(map: Map<string, StickyEntry>, now: number): void {
  for (const [key, entry] of map.entries()) {
    if (entry.expiresAt <= now) {
      map.delete(key);
    }
  }
}
