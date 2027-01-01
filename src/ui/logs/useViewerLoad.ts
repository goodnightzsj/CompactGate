import { useEffect, useRef } from "react";

/**
 * Shared on-demand load lifecycle for the log detail viewers: one in-flight
 * request at a time (a newer load or unmount aborts the previous one), stale
 * responses after abort are ignored, and focus is restored into the viewer
 * only when the trigger button still held focus when the load settled.
 */
export function useViewerLoad<T>(options: {
  onStart: () => void;
  onLoaded: (payload: T) => void;
  onError: (cause: unknown) => void;
}) {
  const pending = useRef<AbortController | null>(null);
  const restoreFocus = useRef(false);
  useEffect(() => () => pending.current?.abort(), []);
  async function load(trigger: HTMLButtonElement, request: (signal: AbortSignal) => Promise<T>): Promise<void> {
    pending.current?.abort();
    restoreFocus.current = false;
    const controller = new AbortController();
    pending.current = controller;
    options.onStart();
    try {
      const payload = await request(controller.signal);
      if (controller.signal.aborted) return;
      restoreFocus.current = document.activeElement === trigger;
      options.onLoaded(payload);
    } catch (cause) {
      if (controller.signal.aborted) return;
      restoreFocus.current = document.activeElement === trigger;
      options.onError(cause);
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }
  return { pending, restoreFocus, load };
}
