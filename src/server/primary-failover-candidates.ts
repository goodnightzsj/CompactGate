import { createHash } from "node:crypto";
import type {
  CompactGateConfig,
  SavedConfigProfile,
  UpstreamApiKey,
  UpstreamConfig
} from "../shared/types.js";
import { cloneConfig } from "./config-internals.js";
import { enabledApiKeyPool, DIRECT_API_KEY_ID, resolveUpstreamCredential, credentialCandidateId } from "./credentials.js";
import { isRecord } from "./http-utils.js";
import type { PrimaryCandidate } from "./primary-failover-types.js";

/**
 * Expand each codex profile into one candidate per schedulable key. Health,
 * cooldowns and stickiness use escaped candidate IDs so keys recover independently.
 * Direct credentials keep the profile ID even when backup keys are added;
 * ordinary pool entries use `profileId#keyId`.
 */
export function codexPrimaryCandidates(config: CompactGateConfig): PrimaryCandidate[] {
  const scope = config.profile_scopes?.codex;
  if (!scope?.profiles?.length || !scope.active_profile_id) {
    return [];
  }

  // Capture the catalog once. Only a candidate whose full config is requested
  // needs its own writable copy of it.
  const snapshot = cloneConfig(config);
  const eligible = (snapshot.profile_scopes?.codex?.profiles ?? [])
    .filter((profile) => Boolean(readProfilePrimary(profile)));
  const activeIndex = eligible.findIndex((profile) => profile.id === scope.active_profile_id);
  // The profile's position in the failover sequence, rotated so the active
  // profile is order 0. Keys inherit it: `fill_first` offsets each key from it,
  // `spread` shares it so the top-K weighted pick distributes across the keys.
  const profileOrder = (index: number) =>
    activeIndex >= 0 ? (index - activeIndex + eligible.length) % eligible.length : index;

  const runtimeStrategy = snapshot.primary.key_strategy ?? "fill_first";
  const candidates: PrimaryCandidate[] = [];

  // fill_first needs globally unique orders — keys must be strictly adjacent to
  // their profile — so walk the rotated sequence and number the flattened list.
  // A per-profile `profileOrder + keyIndex` would collide A's second key with
  // B's first and blend two profiles into one top-K window.
  const rotation = eligible
    .map((profile, index) => ({ profile, index }))
    .sort((left, right) => profileOrder(left.index) - profileOrder(right.index));
  // One counter for both strategies. Strategy is per profile, so a spread profile
  // taking `profileOrder(index)` while its fill_first neighbours counted keys
  // drew from two independent numbering spaces over the same field — with a mixed
  // pool that collided different profiles' keys on one order, and `scoreCandidate`
  // weights order at 500 points, so the profile priority silently blended.
  let sequentialOrder = 0;

  for (const { profile } of rotation) {
    const profilePrimary = readProfilePrimary(profile) as Partial<UpstreamConfig>;
    const mergedPrimary = {
      ...snapshot.primary,
      ...profilePrimary,
      // These fields belong to the profile even when its saved entry omits them.
      api_keys: profilePrimary.api_keys,
      api_key_priority: profilePrimary.api_key_priority,
      oauth_account_id: profilePrimary.oauth_account_id
    };
    // The request has already chosen primary reuse versus a fixed split route.
    const compact = snapshot.compact.upstream_mode === "primary" && "compact" in profile.config
      ? { ...snapshot.compact, ...profile.config.compact, upstream_mode: snapshot.compact.upstream_mode }
      : snapshot.compact;
    // Strategy is a per-profile choice with the runtime primary as its default.
    const spread = (
      (profilePrimary as Partial<{ key_strategy: string }>).key_strategy ??
      runtimeStrategy
    ) === "spread";
    const pool = enabledApiKeyPool(mergedPrimary);
    // spread: every key of this profile shares one slot, so they land in the same
    // top-K score window and the weighted pick distributes across them. The slot
    // still comes from the shared counter, which keeps it distinct from any other
    // profile's keys.
    const sharedOrder = sequentialOrder;

    // Every key of the active profile carries the active bonus. Marking only
    // the first key gave it +1000, which pushed its spread siblings out of the
    // top-K window and silently reverted the pool to fill_first.
    const profileIsActive = profile.id === scope.active_profile_id;
    const rotationOptOut = (profilePrimary as Partial<{ rotation_opt_out: boolean }>)
      .rotation_opt_out === true;

    if (pool.length <= 1) {
      // Single key (or none): the profile itself is the candidate, exactly as
      // before pools existed. A one-entry pool keeps its composite id so that
      // adding a second key later starts the new key's history from zero without
      // touching the first key's. The direct `api_key` is the exception —
      // it is what every pool-free profile has always been, so it keeps the plain
      // profile id rather than minting `profile#__direct__` and orphaning every
      // stored state domain and session pin on upgrade.
      const single = pool[0]?.id === DIRECT_API_KEY_ID ? undefined : pool[0];
      candidates.push(buildCandidate({
        id: credentialCandidateId(profile.id, single?.id ?? null),
        profileId: profile.id,
        keyId: single?.id ?? null,
        keyLabel: single?.label ?? null,
        keyPriority: pool[0]?.priority ?? 0,
        name: single?.label ? `${profile.name} · ${single.label}` : profile.name,
        order: sequentialOrder++,
        active: profileIsActive,
        rotationOptOut,
        ...(single?.model_access ? { keyModelAccess: single.model_access } : {}),
        ...(single?.admission ? { keyAdmission: single.admission } : {}),
        ...(single?.rate_limit ? { keyRateLimit: single.rate_limit } : {})
      }, snapshot, mergedPrimary, compact, single));
      continue;
    }

    pool.forEach((key, keyIndex) => {
      candidates.push(buildCandidate({
        id: credentialCandidateId(profile.id, key.id),
        profileId: profile.id,
        keyId: key.id,
        keyLabel: key.label || null,
        keyPriority: key.priority ?? 0,
        name: key.label ? `${profile.name} · ${key.label}` : `${profile.name} · #${keyIndex + 1}`,
        // fill_first burns one key before the next; spread shares the profile's
        // slot so sibling keys land in the same top-K score window.
        order: spread ? sharedOrder : sequentialOrder++,
        active: profileIsActive,
        rotationOptOut,
        ...(key.model_access ? { keyModelAccess: key.model_access } : {}),
        ...(key.admission ? { keyAdmission: key.admission } : {}),
        ...(key.rate_limit ? { keyRateLimit: key.rate_limit } : {})
      }, snapshot, mergedPrimary, compact, key));
    });

    if (spread) {
      // Consume the shared slot so the next profile cannot be numbered onto it.
      sequentialOrder += 1;
    }
  }

  return candidates;
}

/**
 * One signature per candidate rather than one for the whole set. Health and
 * stickiness are per candidate, so a change to one key must only invalidate
 * that key — collapsing them into a single string made rotating one credential
 * wipe every session's account pin and un-quarantine unrelated broken accounts.
 */
export function candidateSignatures(candidates: PrimaryCandidate[]): Map<string, string> {
  return new Map(candidates.map((candidate) => [candidate.id, profileSignature(candidate)]));
}

function buildCandidate(
  metadata: Omit<PrimaryCandidate, "config" | "primary" | "compact">,
  snapshot: CompactGateConfig,
  mergedPrimary: CompactGateConfig["primary"],
  profileCompact: CompactGateConfig["compact"],
  key: UpstreamApiKey | undefined
): PrimaryCandidate {
  // Resolving a selected key must never fall through to a sibling in its pool.
  const keyModelOverride = key?.model_override?.trim() || "";
  const primary = structuredClone(key ? {
    ...mergedPrimary,
    api_key: key.api_key,
    api_keys: [],
    ...(keyModelOverride ? { model_override: keyModelOverride } : {})
  } : mergedPrimary);
  // A per-key model override is the final upstream model for this candidate,
  // including compact plans that would otherwise derive the linked template.
  const compact = structuredClone(keyModelOverride
    ? { ...profileCompact, model_mode: "custom" as const, model_override: keyModelOverride }
    : profileCompact);
  let owned: CompactGateConfig | undefined;
  return {
    ...metadata,
    get primary() {
      return owned?.primary ?? primary;
    },
    get compact() {
      return owned?.compact ?? compact;
    },
    get config() {
      return owned ??= { ...cloneConfig(snapshot), primary, compact };
    }
  };
}

function profileSignature({ id, primary }: PrimaryCandidate): string {
  return [
    id,
    primary.base_url,
    primary.api_key_env,
    primary.upstream_protocol,
    primary.model_override ?? "",
    primary.reasoning_effort,
    primary.state_domain_id,
    primaryTransportSignature(primary),
    primaryCredentialSignature(primary)
  ].join("|");
}

function primaryTransportSignature(primary: CompactGateConfig["primary"]): string {
  return createHash("sha256").update(JSON.stringify({
    extra_headers: Object.entries(primary.extra_headers).sort(([left], [right]) => left.localeCompare(right)),
    proxy_url: primary.proxy_url
  })).digest("hex");
}

function primaryCredentialSignature(primary: CompactGateConfig["primary"]): string {
  const credential = resolveUpstreamCredential("primary", primary);
  return [
    credential.apiKeySource,
    credential.activeApiKeyEnv ?? "",
    credential.oauthAccountId ?? "",
    credential.apiKey ? createHash("sha256").update(credential.apiKey).digest("hex") : ""
  ].join(":");
}

function readProfilePrimary(profile: SavedConfigProfile): Partial<UpstreamConfig> | null {
  const config = profile.config;
  if (!isRecord(config) || !isRecord(config.primary)) {
    return null;
  }

  return config.primary as Partial<UpstreamConfig>;
}
