import type {
  ClaudeModelMap,
  ClaudeSceneMap,
  ConfigProfileScope,
  ModelAccessMode,
  PrimaryKeyStrategy,
  PrimaryReasoningEffort,
  PrimaryStatePortabilityMode,
  PublicConfig,
  UpstreamProtocol,
  WebSearchFallbackTrigger
} from "../../shared/types.js";

/** Draft shape of one model access policy: mode plus one model name per line. */
export interface ModelAccessFormState {
  mode: ModelAccessMode;
  modelsText: string;
}

export type SaveState = "idle" | "saving" | "saved" | "error";

export type ProfileActionState =
  | "idle"
  | "saving"
  | "saved"
  | "updating"
  | "updated"
  | "reordering"
  | "reordered"
  | "duplicating"
  | "duplicated"
  | "deleting"
  | "deleted"
  | "applying"
  | "applied"
  | "error";

export interface AdmissionFormState {
  maxInFlight: number | "";
  maxPending: number | "";
  maxWaitMs: number | "";
}

export interface RateLimitFormState {
  maxRequests: number | "";
  windowMs: number | "";
}

export interface FormKeyPoolEntry {
  /** Stable handle from the saved pool; new draft entries get a fresh uuid. */
  id: string;
  label: string;
  /** Newly typed secret. Empty means "keep the stored one" — the public config
   * never returns plaintext, so the merge inherits by id on the server. */
  apiKey: string;
  enabled: boolean;
  /** Empty is allowed while editing and saves as the default priority, 0. */
  priority: number | "";
  /** Four trailing characters of the stored secret, for telling keys apart. */
  tail: string;
  /** Optional per-key local model filter; absent/null means all models. */
  modelAccess?: ModelAccessFormState | null;
  /** Optional final upstream model for this key; absent inherits the saved value. */
  modelOverride?: string;
  /** Optional per-key admission limit; absent/null means unlimited with no queue. */
  admission?: AdmissionFormState | null;
  /** Optional per-key local rate limit; absent/null means unlimited. */
  rateLimit?: RateLimitFormState | null;
}

export interface WebSearchFallbackEndpointFormState {
  url: string;
  authorizationEnv: string;
  toolName: string;
}

export interface WebSearchFallbackFormState {
  /** Off saves `web_search_fallback: null`, removing the stored block. */
  enabled: boolean;
  onError: WebSearchFallbackTrigger;
  /** Empty while the box is cleared; omitted from the patch like logging limits. */
  maxSearches: number | "";
  mysearch: WebSearchFallbackEndpointFormState;
  tavily: WebSearchFallbackEndpointFormState;
}

export type ConfigFormState = {
  /** Pending import-time connection edits cannot inherit the imported secrets. */
  importConnectionConflict: boolean;
  listen: string;
  codexPrimaryBaseUrl: string;
  codexPrimaryOAuthAccountId: string;
  codexPrimaryApiKey: string;
  codexPrimaryApiKeyPriority: number | "";
  clearCodexPrimaryApiKey: boolean;
  codexPrimaryCredentialPresetId: string;
  codexPrimaryUpstreamProtocol: UpstreamProtocol;
  primaryModelOverride: string;
  primaryReasoningEffort: PrimaryReasoningEffort;
  primaryStateDomainId: string;
  primaryStatePortability: PrimaryStatePortabilityMode;
  codexPrimaryApiKeys: FormKeyPoolEntry[];
  codexPrimaryKeyStrategy: PrimaryKeyStrategy;
  codexPrimaryRotationOptOut: boolean;
  codexPrimaryStickyReserveSeconds: number;
  codexPrimaryModelAccess: ModelAccessFormState | null;
  codexCompactBaseUrl: string;
  codexCompactOAuthAccountId: string;
  codexCompactApiKey: string;
  clearCodexCompactApiKey: boolean;
  codexCompactCredentialPresetId: string;
  codexCompactUpstreamProtocol: UpstreamProtocol;
  codexCompactModelAccess: ModelAccessFormState | null;
  claudePrimaryBaseUrl: string;
  claudePrimaryOAuthAccountId: string;
  claudePrimaryApiKey: string;
  claudePrimaryApiKeyPriority: number | "";
  clearClaudePrimaryApiKey: boolean;
  claudePrimaryCredentialPresetId: string;
  claudePrimaryUpstreamProtocol: UpstreamProtocol;
  claudePrimaryApiKeys: FormKeyPoolEntry[];
  claudePrimaryKeyStrategy: PrimaryKeyStrategy;
  claudePrimaryRotationOptOut: boolean;
  claudePrimaryStickyReserveSeconds: number;
  claudePrimaryModelAccess: ModelAccessFormState | null;
  claudeModelMap: ClaudeModelMap;
  claudeSceneMap: ClaudeSceneMap;
  claudeLongContextBytes: number | "";
  claudeCompactBaseUrl: string;
  claudeCompactOAuthAccountId: string;
  claudeCompactApiKey: string;
  clearClaudeCompactApiKey: boolean;
  claudeCompactCredentialPresetId: string;
  claudeCompactUpstreamProtocol: UpstreamProtocol;
  claudeCompactModelOverride: string;
  claudeCompactUpstreamMode: "split" | "primary";
  upstreamMode: "split" | "primary";
  modelMode: "linked" | "custom";
  modelTemplate: string;
  modelOverride: string;
  autoSchedulePrimaryFailover: boolean;
  timeoutPrimaryMs: number;
  timeoutCompactMs: number;
  timeoutClaudeMs: number;
  loggingPersistBody: boolean;
  loggingKeepRecent: number;
  loggingCaptureDir: string;
  loggingCaptureBodyMaxMiB: number;
  loggingCaptureDirMaxGiB: number;
  loggingMaxDatabaseMiB: number;
  webSearchFallback: WebSearchFallbackFormState;
};

export type ConfigTab =
  | "profiles"
  | "routes"
  | "model"
  | "search"
  | "logging"
  | "portable";
export type PublicConfigProfile = PublicConfig["profiles"][number];
export type ProfileDeleteCandidate = { scope: ConfigProfileScope; profile: PublicConfigProfile; revision: string };
export type ProfileOverwriteCandidate = {
  willApply: boolean;
  scope: ConfigProfileScope;
  profile: PublicConfigProfile;
  suggestedName: string;
  confirm: () => Promise<boolean>;
};
export type ProfileDropPosition = "before" | "after";
