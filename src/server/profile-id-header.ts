export const REQUEST_PROFILE_HEADER = "x-compactgate-profile";
export const ENCODED_PROFILE_HEADER = "x-compactgate-profile-encoded";

export function profileIdHeader(id: string): [string, string] {
  return /^[\x20-\x7e]+$/.test(id)
    ? [REQUEST_PROFILE_HEADER, id]
    : [ENCODED_PROFILE_HEADER, Buffer.from(JSON.stringify(id)).toString("base64url")];
}
