import type { KeyAdmissionPolicy } from "./types.js";

export const MAX_ADMISSION_IN_FLIGHT = 1024;
export const MAX_ADMISSION_PENDING = 1024;
export const MAX_ADMISSION_WAIT_MS = 3_600_000;

export const DEFAULT_ADMISSION_POLICY: KeyAdmissionPolicy = {
  max_in_flight: 1,
  max_pending: 4,
  max_wait_ms: 30_000
};
