import { createHash } from "node:crypto";
import { urlToHttpOptions } from "node:url";
import type { CompactGateConfig, PrimaryUpstreamConfig } from "../shared/types.js";
import { codexPrimaryCandidates } from "./primary-failover-candidates.js";
import { credentialCandidateId, resolveUpstreamCredential, upstreamResourceHeaderIdentity } from "./credentials.js";

/**
 * Bind successful requests to the effective account and base path. Config-only
 * domains lack passthrough identity and are diagnostic hints, not source proof.
 * An explicit state_domain_id can declare that several resources share state.
 */
export function stateDomainForPrimary(
  primary: PrimaryUpstreamConfig,
  profileId: string | null = null,
  keyId: string | null = null,
  resource?: { headers: readonly [string, string][]; upstream: URL }
): string {
  const explicit = primary.state_domain_id.trim();
  if (explicit) {
    return explicit;
  }
  const base = new URL(primary.base_url);
  const domain = primary.oauth_account_id ? `oauth:${primary.oauth_account_id}:${base.origin}`
    : profileId ? `profile:${credentialCandidateId(profileId, keyId)}:${base.origin}` : base.origin;
  if (resource) {
    // Node generates Basic authorization from URL userinfo only without an explicit header.
    const urlAuth = !primary.oauth_account_id && !resource.headers.some(([name, value]) => name === "authorization" && value)
      ? urlToHttpOptions(resource.upstream).auth ?? "" : "";
    const headers = urlAuth ? upstreamResourceHeaderIdentity({ ...Object.fromEntries(resource.headers),
      authorization: `Basic ${Buffer.from(urlAuth).toString("base64")}` }, resource.headers.map(([name]) => name)) : resource.headers;
    return `provider-state-v2:${hashStateDomain(JSON.stringify([
      domain, base.pathname.replace(/\/+$/, ""), resource.upstream.search, headers
    ]))}`;
  }
  if (primary.oauth_account_id) {
    return domain;
  }
  const credential = resolveUpstreamCredential("primary", primary).apiKey;
  return credential ? `${domain}:credential:${hashStateDomain(credential)}` : domain;
}

/** Pre-resource bindings cannot prove which passthrough account created state. */
export function isLegacyDefaultStateDomain(domain: string): boolean {
  return /^(?:profile:[^:]+:|oauth:[^:]+:)?https?:\/\/[^/]+$/.test(domain);
}

export function stateDomainForProfile(
  config: CompactGateConfig,
  profileId: string | null
): string | null {
  if (!profileId) {
    return null;
  }
  // Matching by profileId rather than composite candidate id: the persisted
  // provider-state binding table and the `x-compactgate-profile` header are
  // profile-scoped, and a pooled profile's first key is its representative.
  const candidate = codexPrimaryCandidates(config)
    .filter((item) => item.profileId === profileId)
    .sort((left, right) => left.order - right.order)[0];
  return candidate
    ? stateDomainForPrimary(candidate.primary, profileId, candidate.keyId)
    : null;
}

export function hashStateDomain(stateDomain: string): string {
  return `sha256:${createHash("sha256").update(stateDomain).digest("hex")}`;
}
