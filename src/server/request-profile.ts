import type { IncomingHttpHeaders } from "node:http";
import type {
  CompactGateConfig,
  ConfigProfileScope
} from "../shared/types.js";
import { ConfigError } from "./config-internals.js";
import { applyProfile } from "./config-profile-mutations.js";
import { getProfileScopeState } from "./config-profile-scope.js";
import { readHeaderString } from "./http-utils.js";

import { ENCODED_PROFILE_HEADER, profileIdHeader, REQUEST_PROFILE_HEADER } from "./profile-id-header.js";
export { REQUEST_PROFILE_HEADER };

export interface RequestScopedProfile {
  config: CompactGateConfig;
  profileId: string;
  profileName: string;
  source: "explicit";
}

export function resolveRequestScopedProfile(
  config: CompactGateConfig,
  scope: ConfigProfileScope,
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined
): RequestScopedProfile | null {
  const profileId = readHeaderString(headers[REQUEST_PROFILE_HEADER]);
  const encoded = readHeaderString(headers[ENCODED_PROFILE_HEADER]);
  if (!profileId && !encoded) {
    return null;
  }
  if (!isLoopbackAddress(remoteAddress)) {
    throw new ConfigError("x-compactgate-profile is accepted only from loopback clients.");
  }

  if (profileId && encoded) throw new ConfigError("Specify only one profile header.");
  const profile = getProfileScopeState(config, scope).profiles.find(({ id }) => {
    if (profileId) return id === profileId;
    const [name, value] = profileIdHeader(id);
    return name === ENCODED_PROFILE_HEADER && value === encoded;
  });
  if (!profile) {
    throw new ConfigError(`Profile not found: ${profileId ?? encoded}.`);
  }

  const selected = applyProfile(config, scope, profile.id);
  return {
    config: scope === "codex"
      ? {
          ...selected,
          primary_failover: {
            ...selected.primary_failover,
            auto_schedule: false
          }
        }
      : selected,
    profileId: profile.id,
    profileName: profile.name,
    source: "explicit"
  };
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  const address = remoteAddress?.split("%")[0]?.toLowerCase();
  return Boolean(
    address === "::1" ||
    address === "0:0:0:0:0:0:0:1" ||
    address?.startsWith("127.") ||
    address?.startsWith("::ffff:127.")
  );
}
