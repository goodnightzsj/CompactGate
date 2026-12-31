import type { KeyAdmissionPolicy } from "../../shared/types.js";
import type { AdmissionFormState } from "./types.js";

export function admissionFromPolicy(policy: KeyAdmissionPolicy | undefined): AdmissionFormState | null {
  return policy
    ? {
        maxInFlight: policy.max_in_flight,
        maxPending: policy.max_pending,
        maxWaitMs: policy.max_wait_ms
      }
    : null;
}

export function admissionToPolicy(form: AdmissionFormState | null | undefined): KeyAdmissionPolicy | null {
  if (!form) return null;
  const value = (input: number | "") => (input === "" || Number.isNaN(input) ? Number.NaN : input);
  return {
    max_in_flight: value(form.maxInFlight),
    max_pending: value(form.maxPending),
    max_wait_ms: value(form.maxWaitMs)
  };
}

export function admissionPolicyKey(form: AdmissionFormState | null | undefined): string {
  const policy = admissionToPolicy(form);
  return policy ? JSON.stringify(policy) : "";
}
