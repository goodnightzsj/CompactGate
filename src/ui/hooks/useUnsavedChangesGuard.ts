import { useEffect } from "react";

/**
 * Asks the browser to confirm before closing or reloading the tab while
 * unsaved config drafts exist. In-app navigation keeps the drafts in memory,
 * so only the native unload prompt is guarded here.
 */
export function useUnsavedChangesGuard(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return undefined;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Required by Chromium to show the confirmation prompt.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [enabled]);
}
