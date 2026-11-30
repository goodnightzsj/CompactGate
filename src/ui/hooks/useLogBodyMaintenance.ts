import { useRef, useState } from "react";
import type { LogBodyPurgeResult } from "../../shared/types.js";
import { api, errorSummary } from "../shared/api.js";

export function useLogBodyMaintenance() {
  const running = useRef(false);
  const [outcome, setOutcome] = useState<
    { state: "idle" | "running" } |
    { state: "success"; result: LogBodyPurgeResult } |
    { state: "error"; error: string }
  >({ state: "idle" });

  async function purgeStoredBodies() {
    if (running.current) return;
    running.current = true;
    setOutcome({ state: "running" });
    try {
      const result = await api<LogBodyPurgeResult>("/api/logs/maintenance/purge-bodies", {
        method: "POST", body: JSON.stringify({ confirm: true })
      });
      setOutcome({ state: "success", result });
    } catch (error) {
      setOutcome({ state: "error", error: errorSummary(error) });
    } finally {
      running.current = false;
    }
  }

  return { outcome, purgeStoredBodies, dismiss: () => { if (!running.current) setOutcome({ state: "idle" }); } };
}
