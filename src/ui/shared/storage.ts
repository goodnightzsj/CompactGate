export type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Browser localStorage, or null when unavailable (SSR, blocked storage). */
export function defaultStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
