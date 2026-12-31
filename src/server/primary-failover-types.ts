import type { IncomingHttpHeaders } from "node:http";
import type { CompactGateConfig, KeyAdmissionPolicy, KeyRateLimitPolicy, ModelAccessPolicy, PrimarySelectionReason, RequestResultCategory, StreamOutcome } from "../shared/types.js";
import type { TokenUsageMetrics } from "./usage-types.js";

export type { PrimarySelectionReason };

export type PrimaryResultCategory = RequestResultCategory;

export interface PrimaryRouteRequestContext {
  endpoint?: string | null;
  method?: string;
  model?: string | null;
  modelRoute?: "primary" | "compact";
  previousResponseId?: string | null;
  remoteConversationId?: string | null;
  sessionKey?: string | null;
  compactionStateKey?: string | null;
}

export type PrimarySelectionSkipReason =
  | "local_rate_limited"
  | "model_access"
  | "rotation_opt_out"
  | "cooling"
  | "quarantined"
  | "rate_limited"
  | "sticky_only"
  | "model_cooldown";

export interface PrimarySelectionSkip {
  candidateId: string;
  keyId: string | null;
  keyLabel: string | null;
  reason: PrimarySelectionSkipReason;
}

export interface PrimaryRouteSelection {
  config: CompactGateConfig;
  /** The profile id, never the composite candidate id — `applyProfile` and the
   * provider-state binding table are profile-scoped. */
  profileId: string | null;
  /** The selected key within a pooled profile, null when the profile has no pool. */
  keyId: string | null;
  /** The selected key's label from the pool; null for the profile's own key. */
  keyLabel: string | null;
  /** Composite `profileId#keyId` that health and stickiness are keyed by. */
  candidateId: string | null;
  profileName: string | null;
  generation: number;
  healthVersion: number;
  healthFailures: number;
  context: Required<PrimaryRouteRequestContext>;
  /** Why this candidate won; recorded in the request decision timeline. */
  reason?: PrimarySelectionReason;
  /** Selected key's local model filter, when the candidate is a pool entry. */
  keyModelAccess?: ModelAccessPolicy;
  /** Selected key's optional admission policy; absent means no hard cap/queue. */
  keyAdmission?: KeyAdmissionPolicy;
  /** Selected key's optional local rate limit; absent means unlimited. */
  keyRateLimit?: KeyRateLimitPolicy;
  /** Local model access refusal reason; set only when reason is model_not_available. */
  modelAccessError?: string;
  /** Hard-excluded candidates in automatic selection; absent when none were skipped. */
  skipped?: PrimarySelectionSkip[];
}

export interface PrimaryRouteResult {
  status: number;
  accountFailure?: "auth" | "quota" | null;
  errorSummary: string | null;
  streamOutcome?: StreamOutcome | null;
  responseHeaders?: IncomingHttpHeaders;
  responseBody?: Buffer;
  firstTokenMs?: number | null;
  responseId?: string | null;
  usage?: TokenUsageMetrics;
}

export interface PrimaryCandidate {
  /** Composite `profileId#keyId` for pooled profiles, plain profile id otherwise. */
  id: string;
  profileId: string;
  keyId: string | null;
  keyLabel: string | null;
  name: string;
  /** Admission tier within this profile only; does not affect its identity. */
  keyPriority: number;
  readonly config: CompactGateConfig;
  readonly primary: CompactGateConfig["primary"];
  readonly compact: CompactGateConfig["compact"];
  order: number;
  active: boolean;
  /** Account-bound credential: automatic rotation must skip it, manual use must not. */
  rotationOptOut: boolean;
  /** Pool key's local model filter; absent for direct keys. */
  keyModelAccess?: ModelAccessPolicy;
  /** Pool key's optional admission policy; absent for direct keys or unlimited keys. */
  keyAdmission?: KeyAdmissionPolicy;
  /** Pool key's optional local rate limit; absent for direct keys or unlimited keys. */
  keyRateLimit?: KeyRateLimitPolicy;
}
