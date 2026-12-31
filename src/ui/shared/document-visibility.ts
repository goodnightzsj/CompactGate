/** Subscribes to document visibility changes; returns the unsubscribe callback. */
export function subscribeDocumentVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** Client snapshot for `useSyncExternalStore`; callers supply their own server snapshot. */
export function isDocumentVisible(): boolean {
  return document.visibilityState === "visible";
}
