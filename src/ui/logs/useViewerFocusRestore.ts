import { useLayoutEffect } from "react";

/**
 * After a viewer state change, moves focus back into the viewer when the
 * triggering button unmounted and focus fell back to `document.body`.
 */
export function useViewerFocusRestore(
  restoreFocus: { current: boolean },
  viewState: string,
  container: { current: HTMLElement | null }
): void {
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body) return;
    const destination = container.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], button')
      ?? container.current;
    destination?.focus();
  }, [viewState]);
}
